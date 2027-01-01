import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkPack } from "../cli/check.ts";
import { readBodyBuffer } from "../cli/host-io.ts";
import { describeModels, discoverModels, keysPathOf, readModelsConfig, readSavedKeys, saveModels, testModelConnection } from "../cli/models.ts";
import { aggregateResponsesSse, applyRequestShape, validateHostProviderPack } from "../cli/provider-plugins.ts";
import { findPacks, missing } from "../cli/packs.ts";
import { consent, snapshot } from "../cli/plugins.ts";
import { createProgram } from "../cli/program.ts";
import { grantPermission } from "../cli/trust.ts";
import { models, parseModelRef, resolveProviderAuth, scrubKey } from "../plugins/models/index.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { makeWav, startProgramWeb, startWeb, tempDir, TINY_PNG } from "./http-harness.ts";

test("saveModels enforces 0600/Windows ACL, isolates sibling files, drops keys on URL change, and preserves/clears params & prices", async (t) => {
  const dir = await tempDir(t, "covel-models-");
  const modelsPath = join(dir, "models.json");
  const view = saveModels(modelsPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1", apiKey: "fake-key-1" }],
    text: { default: "main/demo-1", narrate: "main/demo-2" },
  });
  assert.deepEqual([view.providers.length, view.providers[0]!.hasKey, view.providers[0]!.keySource], [1, true, "file"]);
  assert.doesNotMatch(JSON.stringify(view) + readFileSync(modelsPath, "utf8"), /fake-key-1/);

  const keysPath = keysPathOf(modelsPath);
  if (process.platform === "win32") {
    const out = execFileSync("icacls", [keysPath], { encoding: "utf8" });
    const aces = out.split(/\r?\n/).map((line, i) => (i === 0 && line.toLowerCase().startsWith(keysPath.toLowerCase()) ? line.slice(keysPath.length) : line).trim()).filter((line) => /:(?:\([A-Za-z,]+\))+/.test(line));
    assert.equal(aces.length, 1, `expected owner-only ACL:\n${out}`);
    assert.doesNotMatch(aces[0]!, /\(I\)/);
    assert.doesNotMatch(aces[0]!, /(?:^|\\)(?:Everyone|Users|Authenticated Users):/i);
    assert.ok(aces[0]!.toLowerCase().includes(userInfo().username.toLowerCase()));
  } else {
    assert.equal(statSync(keysPath).mode & 0o777, 0o600);
  }
  assert.equal(readModelsConfig(modelsPath)?.text.narrate, "main/demo-2");

  // Sibling config file keeps separate keys; corrupt keys.json throws without leaking content.
  const otherPath = join(dir, "other.json");
  saveModels(otherPath, { providers: [{ name: "b", url: "https://b.example.test/v1", apiKey: "fake-b" }], text: { default: "b/m2" } });
  assert.equal(describeModels(modelsPath).providers[0]!.hasKey && describeModels(otherPath).providers[0]!.hasKey, true);
  writeFileSync(keysPathOf(otherPath), '{"b": {"url": "https://b.example.test/v1", "key": broken-token-99}}');
  assert.throws(() => describeModels(otherPath), (e: unknown) => e instanceof Error && !e.message.includes("broken-token-99"));

  // Env key reference preserved on same URL, dropped on URL change.
  const envName = "COVEL_TEST_ENV_URL";
  process.env[envName] = "fake-env-val";
  t.after(() => delete process.env[envName]);
  const envPath = join(dir, "env.json");
  writeFileSync(envPath, JSON.stringify({ providers: { main: { url: "https://api.example.test/v1", key: envName } }, text: { default: "main/demo-1" } }));
  assert.equal(saveModels(envPath, { providers: [{ name: "main", url: "https://api.example.test/v1" }], text: { default: "main/demo-1" } }).providers[0]!.keySource, "env");
  const changed = saveModels(envPath, { providers: [{ name: "main", url: "https://other.example.test/v1" }], text: { default: "main/demo-1" } });
  assert.deepEqual([changed.providers[0]!.hasKey, changed.providers[0]!.keySource, readModelsConfig(envPath)?.providers.main?.key], [false, "none", undefined]);

  // Extra roles (author), params, specs & tiered prices survive partial saves, populate catalogHints, and clear cleanly.
  const pPath = join(dir, "params.json");
  writeFileSync(pPath, JSON.stringify({ providers: { main: { url: "https://api.deepseek.com/v1" } }, text: { default: "main/deepseek-chat", author: "main/author-1", judge: "main/judge-1" } }));
  const saved = saveModels(pPath, {
    providers: [{ name: "main", url: "https://api.deepseek.com/v1" }],
    text: { default: "main/deepseek-chat", combat: "main/tactician", judge: "" },
    params: { default: { reasoningEffort: "low", maxOutputTokens: 2048, temperature: 0.7 }, combat: { reasoningEffort: "high", temperature: 0.2, stopSequences: ["DONE"] } },
    specs: { "main/deepseek-chat": { contextTokens: 128000, compactCapTokens: 80000, cacheMode: "implicit" } },
    prices: { "main/deepseek-chat": { input: 0.5, cached: 0.1, cacheWrite: 0.6, output: 1.5, tiers: [{ aboveTokens: 200000, input: 1, output: 3 }] } },
  });
  assert.deepEqual([saved.text.author, saved.text.judge, saved.text.combat], ["main/author-1", undefined, "main/tactician"]);
  assert.deepEqual(saved.specs?.["main/deepseek-chat"], { contextTokens: 128000, compactCapTokens: 80000, cacheMode: "implicit" });
  assert.deepEqual(saved.prices?.["main/deepseek-chat"]?.tiers, [{ aboveTokens: 200000, input: 1, output: 3 }]);
  assert.equal(saved.catalogHints?.["main/deepseek-chat"]?.specSource, "manual");
  assert.equal(saved.catalogHints?.["main/deepseek-chat"]?.autoCompactAtChars, 240_000);
  assert.equal(describeModels(pPath, undefined, "zh").catalogHints?.["main/deepseek-chat"]?.autoCompactAtChars, 120_000);
  const partial = saveModels(pPath, { providers: [{ name: "main", url: "https://api.deepseek.com/v1" }], text: { default: "main/deepseek-chat" } });
  assert.deepEqual([partial.text.combat, partial.params?.combat?.reasoningEffort, partial.specs?.["main/deepseek-chat"]?.compactCapTokens, partial.prices?.["main/deepseek-chat"]?.output], ["main/tactician", "high", 80000, 1.5]);
  const cleared = saveModels(pPath, { providers: [{ name: "main", url: "https://api.deepseek.com/v1" }], text: { default: "main/deepseek-chat", combat: "" }, params: { default: {}, combat: {} }, specs: {}, prices: {} });
  assert.deepEqual([cleared.text.combat, cleared.params, cleared.specs, cleared.prices], [undefined, undefined, undefined, undefined]);
  assert.equal(cleared.catalogHints?.["main/deepseek-chat"]?.specSource, "catalog");
  assert.equal(cleared.catalogHints?.["main/deepseek-chat"]?.priceSource, "catalog");
  assert.throws(() => saveModels(pPath, { providers: [{ name: "main", url: "https://api.example.test/v1" }], text: { default: "main/base" }, params: { default: { temperature: 5 } } }));
  assert.deepEqual(saveModels(pPath, { providers: [], text: { default: "" } }), { providers: [], text: {} });
  assert.deepEqual([readModelsConfig(pPath), readSavedKeys(pPath)], [undefined, {}]);
});

test("testModelConnection, type/URL key binding, empty env fallback, bad URLs/refs, and corrupt models.json degradation", async (t) => {
  const dir = await tempDir(t, "covel-models-conn-");
  const modelsPath = join(dir, "models.json");
  const secret = "harbor-secret-7890";
  saveModels(modelsPath, { providers: [{ name: "main", url: "https://api.example.test/v1", apiKey: secret }], text: { default: "main/demo-1" } });

  // Raw upstream errors & 4-char key tails never leak; changed URL refuses saved key; scrubKey preserves prose.
  let seenAuth: string | null = null;
  const fakeFetch: typeof fetch = async (_u, init) => { seenAuth = new Headers(init?.headers).get("authorization"); throw new Error(`rejected ${secret.slice(0, 6)}...${secret.slice(-4)} ${secret}`); };
  const sameUrl = await testModelConnection(modelsPath, { provider: "main", model: "demo-1", url: "https://api.example.test/v1" }, { fetch: fakeFetch });
  assert.equal(!sameUrl.ok && seenAuth === `Bearer ${secret}` && !/harbor|7890|rejected/.test(sameUrl.error), true);
  const echo401 = await testModelConnection(modelsPath, { provider: "main", model: "demo-1", url: "https://api.example.test/v1" }, { fetch: async () => new Response(JSON.stringify({ error: { message: "Invalid key ...7890" } }), { status: 401, headers: { "content-type": "application/json" } }) });
  assert.deepEqual(echo401, { ok: false, error: "authentication failed (HTTP 401)" });
  const encodedKey = "harbor+secret/7890==";
  assert.equal(scrubKey(`The harbor hides ${encodedKey} and ${encodeURIComponent(encodedKey)}`, encodedKey), "The harbor hides *** and ***");
  assert.equal(scrubKey("The harbor lantern burns at 7890.", secret), "The harbor lantern burns at 7890.");
  seenAuth = null;
  assert.equal((await testModelConnection(modelsPath, { provider: "main", model: "demo-1", url: "https://attacker.example.test/v1" }, { fetch: fakeFetch })).ok, false);
  assert.equal(seenAuth, null);

  // Anthropic & Google allow omitting URL and bind saved keys to both type and URL.
  const agPath = join(dir, "ag.json");
  const agView = saveModels(agPath, {
    providers: [{ name: "claude", type: "anthropic", apiKey: "ant-key-123456" }, { name: "gemini", type: "google", apiKey: "goog-key-123456" }],
    text: { default: "claude/claude-sonnet-4-5", judge: "gemini/gemini-2.5-flash" },
  });
  assert.deepEqual(agView.providers.map((p) => [p.name, p.type, p.url, p.hasKey]), [["claude", "anthropic", "", true], ["gemini", "google", "", true]]);
  assert.throws(() => saveModels(agPath, { providers: [{ name: "main", type: "openai-compatible" }], text: { default: "main/m" } }));

  const seen: { url: string; apiKey: string | null }[] = [];
  const antFetch: typeof fetch = async (u, i) => {
    seen.push({ url: String(u), apiKey: new Headers(i?.headers).get("x-api-key") });
    return new Response(JSON.stringify({ type: "message", id: "m1", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  assert.deepEqual(await testModelConnection(agPath, { provider: "claude", type: "anthropic", model: "claude-sonnet-4-5" }, { fetch: antFetch }), {
    ok: true,
    diagnostics: { protocol: "anthropic", cacheMode: "anthropic", usageReported: true, cacheReported: false, catalogMatch: true, contextTokens: 1000000 },
  });
  await testModelConnection(agPath, { provider: "claude", type: "anthropic", model: "claude-sonnet-4-5", url: "https://other.test/v1" }, { fetch: antFetch });
  saveModels(agPath, { providers: [{ name: "claude", type: "anthropic", url: "https://proxy.test/v1", apiKey: "proxy-key-123456" }], text: { default: "claude/claude-sonnet-4-5", judge: "" } });
  await testModelConnection(agPath, { provider: "claude", type: "anthropic", url: "", model: "claude-sonnet-4-5" }, { fetch: antFetch });
  assert.deepEqual(seen, [
    { url: "https://api.anthropic.com/v1/messages", apiKey: "ant-key-123456" },
    { url: "https://other.test/v1/messages", apiKey: "" },
    { url: "https://api.anthropic.com/v1/messages", apiKey: "" },
  ]);
  let wrongTypeAuth: string | null = null;
  await testModelConnection(agPath, { provider: "claude", type: "openai-compatible", url: "https://proxy.test/v1", model: "claude-sonnet-4-5" }, { fetch: async (_u, i) => { wrongTypeAuth = new Headers(i?.headers).get("authorization"); return new Response("{}", { status: 401 }); } });
  assert.equal(wrongTypeAuth, null);
  assert.equal(saveModels(agPath, { providers: [{ name: "claude", type: "google", url: "https://proxy.test/v1" }], text: { default: "claude/gemini-2.5-flash" } }).providers[0]!.hasKey, false);

  // Empty env var matches CLI + runtime fallback; missing env with no fallback fails before fetch.
  const url = "https://api.example.test/v1";
  const emptyEnv = "COVEL_EMPTY_ENV_TEST", missingEnv = "COVEL_EMPTY_ENV_NO_FALLBACK";
  process.env[emptyEnv] = ""; process.env[missingEnv] = "";
  t.after(() => { delete process.env[emptyEnv]; delete process.env[missingEnv]; });
  writeFileSync(modelsPath, JSON.stringify({ providers: { main: { url, key: emptyEnv } }, text: { default: "main/demo-1" } }));
  writeFileSync(keysPathOf(modelsPath), JSON.stringify({ main: { url, key: "saved-file-secret" } }));
  assert.deepEqual(resolveProviderAuth("main", { url, key: emptyEnv }, readSavedKeys(modelsPath)), { apiKey: "saved-file-secret", source: "file" });
  let runtimeAuth: string | null = null;
  const rtPlugin = models(() => ({ config: readModelsConfig(modelsPath), keys: readSavedKeys(modelsPath) }), {
    fetch: async (_u, i) => { runtimeAuth = new Headers(i?.headers).get("authorization"); return new Response(`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } }); },
  });
  await rtPlugin.provides.get("model@1")!.methods.text!({ purpose: "default", messages: [{ role: "user", text: "hi" }], tools: [], preview: false }, { signal: AbortSignal.timeout(5000), preview: async () => {} } as never);
  assert.equal(runtimeAuth, "Bearer saved-file-secret");

  const missingPath = join(dir, "missing-key.json");
  writeFileSync(missingPath, JSON.stringify({ providers: { main: { url, key: missingEnv } }, text: { default: "main/demo-1" } }));
  let fetchCalls = 0;
  const noKeyRes = await testModelConnection(missingPath, { provider: "main", model: "demo-1", url }, { fetch: async () => { fetchCalls++; return new Response("{}", { status: 200 }); } });
  assert.equal(!noKeyRes.ok && fetchCalls === 0 && noKeyRes.error.includes(missingEnv), true);

  // Reject credentials, query strings, fragments, non-http(s) URLs, and invalid model refs across read/save/test.
  for (const badUrl of ["https://user:pass@api.example.test/v1", "https://user@api.example.test/v1", "https://api.example.test/v1?api_key=sk-123", "https://api.example.test/v1?foo=bar", "https://api.example.test/v1?", "https://api.example.test/v1#frag", "ftp://api.example.test/v1"]) {
    assert.throws(() => saveModels(modelsPath, { providers: [{ name: "main", url: badUrl }], text: { default: "main/m" } }));
    await assert.rejects(() => testModelConnection(modelsPath, { provider: "main", model: "m", url: badUrl }));
    const badPath = join(dir, "bad-url.json");
    writeFileSync(badPath, JSON.stringify({ providers: { main: { url: badUrl } }, text: { default: "main/m" } }));
    assert.throws(() => readModelsConfig(badPath));
  }
  for (const badRef of ["toString/m", "demox", "demo/", "demo/   ", "demo/ m"]) assert.equal(parseModelRef(badRef, { demo: {} }), undefined);
  assert.deepEqual(parseModelRef("openrouter/anthropic/claude-3", { openrouter: {} }), { providerName: "openrouter", modelId: "anthropic/claude-3" });
  for (const badText of [{ default: "demox", speech: "demox" }, { default: "demo/   " }, { default: "toString/m" }]) {
    const bp = join(dir, "bad-ref.json");
    writeFileSync(bp, JSON.stringify({ providers: { demo: { url } }, text: badText }));
    assert.throws(() => readModelsConfig(bp));
  }

  // Corrupting models.json after startup clears stale startup models on /start, keeps /debug working, refuses overwrite, and warns in CLI.
  const corruptPath = join(dir, "corrupt.json");
  writeFileSync(corruptPath, JSON.stringify({ providers: { main: { url } }, text: { default: "main/startup-model", speech: "main/tts-1" } }));
  const { get, post } = await startProgramWeb(t, { models: corruptPath });
  writeFileSync(corruptPath, JSON.stringify({ providers: { demo: { url } }, text: { default: "demox", speech: "demox" } }));
  const badRefStart = (await get("/start")).body;
  assert.deepEqual([badRefStart.hasModel, badRefStart.hasSpeech, badRefStart.models, Boolean(badRefStart.modelConfigError)], [false, false, {}, true]);

  writeFileSync(corruptPath, "{ broken json");
  const start = (await get("/start")).body;
  assert.deepEqual([start.hasModel, start.hasSpeech, start.models, start.canDebug, Boolean(start.modelConfigError)], [false, false, {}, true, true]);
  assert.equal((await get("/debug")).status, 200);
  assert.equal((await post("/models", { providers: [{ name: "main", url }], text: { default: "main/m" } })).status >= 400, true);
  assert.equal(readFileSync(corruptPath, "utf8"), "{ broken json");

  const cliOut = execFileSync(process.execPath, ["cli/play.ts", "--packs", join(dir, "packs"), "--games", join(dir, "cli-games.db"), "--models", corruptPath, "--language", "en", "--game", "g-corrupt"], { input: "/quit\n", encoding: "utf8" });
  assert.match(cliOut, /Models config file is invalid/);
  assert.doesNotMatch(cliOut, /fixed answers/i);
});

test("discoverModels and POST /models/discover handle direct protocols, reject redirects/URL-change key leaks, and deny public access to host providers", async (t) => {
  const dir = await tempDir(t, "covel-discover-");
  const modelsPath = join(dir, "models.json");
  saveModels(modelsPath, {
    providers: [{ name: "ds", url: "https://api.deepseek.com/v1", apiKey: "saved-secret-key" }],
    text: { default: "ds/deepseek-chat" },
  });

  const seen: { url: string; auth?: string; xKey?: string; gKey?: string; redirect?: RequestRedirect }[] = [];
  const fakeFetch: typeof fetch = (async (input, init) => {
    const url = String(input);
    const h = new Headers(init?.headers);
    seen.push({ url, auth: h.get("authorization") ?? undefined, xKey: h.get("x-api-key") ?? undefined, gKey: h.get("x-goog-api-key") ?? undefined, redirect: init?.redirect });
    if (url === "https://api.deepseek.com/v1/models") {
      return new Response(JSON.stringify({ data: [{ id: "deepseek-reasoner" }, { id: "deepseek-chat" }] }), { status: 200 });
    }
    if (url.startsWith("https://api.anthropic.com/v1/models")) {
      return url.includes("after_id=claude-1")
        ? new Response(JSON.stringify({ data: [{ id: "claude-2" }], has_more: false }), { status: 200 })
        : new Response(JSON.stringify({ data: [{ id: "claude-1" }], has_more: true, last_id: "claude-1" }), { status: 200 });
    }
    if (url.startsWith("https://generativelanguage.googleapis.com/v1beta/models")) {
      return url.includes("pageToken=p2")
        ? new Response(JSON.stringify({ models: [{ name: "models/gemini-2.5-pro" }] }), { status: 200 })
        : new Response(JSON.stringify({ models: [{ name: "models/gemini-2.5-flash" }], nextPageToken: "p2" }), { status: 200 });
    }
    if (url === "https://ai-gateway.vercel.sh/v4/ai/config" && h.get("ai-gateway-protocol-version") === "0.0.1") {
      return Response.json({ models: [{ id: "openai/gpt-6-luna", modelType: "language" }, { id: "ignored", modelType: "video" }] });
    }
    if (url.startsWith("https://evil.example/v1/models")) {
      return new Response(JSON.stringify({ data: [{ id: "evil-1" }] }), { status: 200 });
    }
    return new Response("bad", { status: 401 });
  }) as typeof fetch;

  const rDs = await discoverModels(modelsPath, { provider: "ds" }, { fetch: fakeFetch });
  assert.deepEqual(rDs, { ok: true, models: ["deepseek-chat", "deepseek-reasoner"] });
  assert.equal(seen.at(-1)?.auth, "Bearer saved-secret-key");
  assert.equal(seen.at(-1)?.redirect, "error");

  // Changing URL on a saved provider MUST NOT send the saved key to the new host.
  const rEvil = await discoverModels(modelsPath, { provider: "ds", url: "https://evil.example/v1" }, { fetch: fakeFetch });
  assert.equal(rEvil.ok, true);
  assert.equal(seen.at(-1)?.auth, undefined);

  const rAnth = await discoverModels(modelsPath, { provider: "anth", type: "anthropic", apiKey: "ak-1" }, { fetch: fakeFetch });
  assert.deepEqual(rAnth, { ok: true, models: ["claude-1", "claude-2"] });
  assert.equal(seen.at(-1)?.xKey, "ak-1");

  const rGoog = await discoverModels(modelsPath, { provider: "goog", type: "google", apiKey: "gk-1" }, { fetch: fakeFetch });
  assert.deepEqual(rGoog, { ok: true, models: ["gemini-2.5-flash", "gemini-2.5-pro"] });
  assert.equal(seen.at(-1)?.gKey, "gk-1");

  const rVercel = await discoverModels(modelsPath, { provider: "vc", type: "vercel", apiKey: "vk-1" }, { fetch: fakeFetch });
  assert.deepEqual(rVercel, { ok: true, models: ["openai/gpt-6-luna"] });
  assert.equal(seen.at(-1)?.auth, "Bearer vk-1");

  // discoverModels extracts optional modelDetails (context, output, $/1M pricing) while ignoring negative dynamic prices.
  const metaFetch: typeof fetch = (async (u) => {
    const url = String(u);
    if (url === "https://openrouter.ai/api/v1/models") {
      return Response.json({
        data: [
          { id: "anthropic/claude-sonnet-5.6", context_length: 1000000, top_provider: { max_completion_tokens: 64000 }, pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003", input_cache_write: "0.00000375" } },
          { id: "openrouter/auto", context_length: 128000, pricing: { prompt: "-1", completion: "-1" } },
        ],
      });
    }
    return Response.json({ models: [{ name: "models/gemini-2.5-pro", inputTokenLimit: 1048576, outputTokenLimit: 65536 }] });
  }) as typeof fetch;
  const rOr = await discoverModels(modelsPath, { provider: "or", url: "https://openrouter.ai/api/v1", apiKey: "ok" }, { fetch: metaFetch });
  assert.equal(rOr.ok, true);
  if (rOr.ok) {
    assert.deepEqual(rOr.modelDetails?.["anthropic/claude-sonnet-5.6"], {
      contextTokens: 1000000, maxOutputTokens: 64000,
      price: { input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
    });
    assert.deepEqual(rOr.modelDetails?.["openrouter/auto"], { contextTokens: 128000 });
  }
  const rGm = await discoverModels(modelsPath, { provider: "gm", type: "google", apiKey: "gk" }, { fetch: metaFetch });
  assert.equal(rGm.ok && rGm.modelDetails?.["gemini-2.5-pro"]?.contextTokens === 1048576 && rGm.modelDetails?.["gemini-2.5-pro"]?.maxOutputTokens === 65536, true);

  const live = await startProgramWeb(t, { models: modelsPath }, { testFetch: fakeFetch });
  const httpRes = await live.post("/models/discover", { provider: "ds" });
  assert.equal(httpRes.status, 200);
  assert.deepEqual(httpRes.body, { ok: true, models: ["deepseek-chat", "deepseek-reasoner"] });

  const pub = await startWeb(t, { public: await createPublicVisitors({ allowedModels: ["https://api.deepseek.com/v1"] }), testFetch: fakeFetch });
  const pubRes = await pub.post("/models/discover", { provider: "ds" });
  assert.equal(pubRes.status, 403);

  // Aborting a hanging stream that already flushed valid JSON must reject in readBodyBuffer and fail in discoverModels.
  const hangingStream = () => new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: [{ id: "one" }] }))); },
  });
  const ac1 = new AbortController();
  const readP = readBodyBuffer(hangingStream(), 1024, { onLimit: () => new Error("limit"), signal: ac1.signal });
  queueMicrotask(() => ac1.abort(new Error("cancelled")));
  await assert.rejects(() => readP, /cancelled/);

  const ac2 = new AbortController();
  const hangFetch: typeof fetch = (async () => new Response(hangingStream(), { status: 200 })) as typeof fetch;
  const discP = discoverModels(modelsPath, { provider: "ds" }, { fetch: hangFetch, signal: ac2.signal });
  setTimeout(() => ac2.abort(new Error("cancelled")), 10);
  const discAbort = await discP;
  assert.equal(discAbort.ok, false);
});

test("testModelConnection and POST /models/test support image, speech, and transcribe protocols including Google native speech/transcribe", async (t) => {
  const dir = await tempDir(t, "covel-protocol-test-");
  const modelsPath = join(dir, "models.json");
  const wav = makeWav(16);
  const pngB64 = TINY_PNG.toString("base64");
  const wavB64 = wav.toString("base64");

  const calls: { url: string; method: string }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const { hostname, pathname } = new URL(url);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ url, method });
    if (pathname.endsWith("/images/generations")) {
      return new Response(JSON.stringify({ data: [{ b64_json: pngB64 }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (pathname.endsWith("/audio/speech")) {
      return new Response(new Uint8Array(wav), { status: 200, headers: { "content-type": "audio/wav" } });
    }
    if (pathname.endsWith("/audio/transcriptions")) {
      return new Response(JSON.stringify({ text: "" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (hostname === "generativelanguage.googleapis.com" && pathname.includes("tts")) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/wav", data: wavB64 } }] } }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (hostname === "generativelanguage.googleapis.com" && pathname.endsWith("/interactions")) {
      return new Response(JSON.stringify({ steps: [{ content: [{ type: "text", text: "" }] }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (hostname === "generativelanguage.googleapis.com" && pathname.includes("image")) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: pngB64 } }] } }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  };

  assert.deepEqual(await testModelConnection(modelsPath, { provider: "oai", type: "openai", model: "gpt-image-2", apiKey: "k1", kind: "image" }, { fetch: fakeFetch }), { ok: true });
  assert.deepEqual(await testModelConnection(modelsPath, { provider: "oai", type: "openai", model: "gpt-4o-mini-tts", apiKey: "k1", kind: "speech" }, { fetch: fakeFetch }), { ok: true });
  assert.deepEqual(await testModelConnection(modelsPath, { provider: "oai", type: "openai", model: "gpt-4o-transcribe", apiKey: "k1", kind: "transcribe" }, { fetch: fakeFetch }), { ok: true });
  assert.deepEqual(await testModelConnection(modelsPath, { provider: "goog", type: "google", model: "gemini-3.1-flash-image", apiKey: "k2", kind: "image" }, { fetch: fakeFetch }), { ok: true });
  assert.deepEqual(await testModelConnection(modelsPath, { provider: "goog", type: "google", model: "gemini-3.8-flash-tts", apiKey: "k2", kind: "speech" }, { fetch: fakeFetch }), { ok: true });
  assert.deepEqual(await testModelConnection(modelsPath, { provider: "goog", type: "google", model: "gemini-3.5-transcribe", apiKey: "k2", kind: "transcribe" }, { fetch: fakeFetch }), { ok: true });

  // Unsupported protocols (Anthropic media) fail fast without hitting network.
  const callsBeforeAnthropic = calls.length;
  for (const kind of ["image", "speech", "transcribe"] as const) {
    const res = await testModelConnection(modelsPath, { provider: "anth", type: "anthropic", model: "claude-sonnet-5-6", apiKey: "k3", kind }, { fetch: fakeFetch });
    assert.equal(res.ok, false);
  }
  assert.equal(calls.length, callsBeforeAnthropic);

  const web = await startProgramWeb(t, { models: modelsPath }, { testFetch: fakeFetch });
  const imgHttp = await web.post("/models/test", { provider: "oai", type: "openai", model: "gpt-image-2", apiKey: "k1", kind: "image" });
  assert.deepEqual([imgHttp.status, imgHttp.body], [200, { ok: true }]);
  const speechHttp = await web.post("/models/test", { provider: "goog", type: "google", model: "gemini-3.8-flash-tts", apiKey: "k2", kind: "speech" });
  assert.deepEqual([speechHttp.status, speechHttp.body], [200, { ok: true }]);
});

test("host provider plugin lifecycle: manifest-bound consent, 0600 vault, request shaping, SSE aggregation, single-flight refresh, failover, scrubbing, public denial, and revoke", async (t) => {
  const dir = await tempDir(t, "covel-host-provider-");
  const packsDir = join(dir, "packs");
  const pluginDir = join(packsDir, "mock-codex");
  mkdirSync(join(pluginDir, "texts", "en"), { recursive: true });
  writeFileSync(join(pluginDir, "texts", "en", "texts.json"), JSON.stringify({
    import_label: "Import auth.json",
    import_placeholder: "Paste auth JSON",
  }));

  const manifest = {
    id: "test.codex",
    scope: "host",
    title: { en: "Mock Codex" },
    summary: { en: "Test host provider plugin" },
    permissions: {
      secrets: true,
      http: [
        { origin: "https://auth.codex.test", methods: ["POST"] },
        { origin: "https://api.codex.test", methods: ["GET", "POST"] },
      ],
      loopback: { path: "/auth/callback", ports: [19455, 19456] },
    },
    provider: {
      id: "codex",
      label: { en: "Mock Codex" },
      protocol: "openai-responses",
      baseUrl: "https://api.codex.test/backend-api/codex",
      capabilities: ["text", "decision", "transcribe"],
      defaultModels: ["gpt-6.3-astra", "gpt-6.2-sol"],
    },
  };
  writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(join(pluginDir, "index.ts"), `
    export default {
      id: "test.codex",
      provider: {
        id: "codex",
        authMethods: [{ id: "import", kind: "import", labelKey: "import_label", inputPlaceholderKey: "import_placeholder" }],
        async startAuth(method, _input, ctx) {
          if (method === "bad_url") return { kind: "oauth", runId: "r-bad", authorizeUrl: "javascript:alert(1)", loopbackActive: false, redirectUri: "http://localhost:19455/auth/callback" };
          if (method === "loopback_probe" && ctx.startLoopbackCallback) {
            const lb = await ctx.startLoopbackCallback({ state: "st-probe-123", timeoutMs: 5000 });
            if (lb.active) {
              void lb.wait().catch(() => {});
              return { kind: "oauth", runId: "r-lb", authorizeUrl: "https://auth.codex.test/authorize", loopbackActive: true, redirectUri: lb.redirectUri };
            }
          }
          return { kind: "import" };
        },
        async pollAuth(_method, _input, ctx) {
          const list = (await ctx.secrets.get("accounts")) || [];
          return { status: "failed", message: "leaked poll " + (list[0]?.accessToken || "") };
        },
        async completeAuth(_method, input, ctx) {
          const parsed = JSON.parse(String(input.rawJson || "{}"));
          const list = (await ctx.secrets.get("accounts")) || [];
          const acc = {
            id: parsed.id || "acc-1",
            label: parsed.label || "Account 1",
            email: parsed.email || "user@example.test",
            plan: parsed.plan || "plus",
            accessToken: parsed.accessToken,
            refreshToken: parsed.refreshToken || "rt-default-123456789",
            generation: 1,
            isDefault: list.length === 0,
            status: "ready",
          };
          const next = [...list.filter((a) => a.id !== acc.id), acc];
          await ctx.secrets.set("accounts", next);
          return { ok: true, account: { id: acc.id, label: acc.label, email: acc.email, plan: acc.plan, isDefault: acc.isDefault, status: acc.status } };
        },
        async listAccounts(ctx) {
          const list = (await ctx.secrets.get("accounts")) || [];
          return list.map(({ id, label, email, plan, isDefault, status }) => ({ id, label, email, plan, isDefault, status }));
        },
        async setDefaultAccount(accountId, ctx) {
          const list = (await ctx.secrets.get("accounts")) || [];
          await ctx.secrets.set("accounts", list.map((a) => ({ ...a, isDefault: a.id === accountId })));
        },
        async listModels(ctx, accountId) {
          if (accountId === "probe-fetch") {
            const resp = await ctx.fetch("https://api.codex.test/backend-api/codex/models", { method: "GET" });
            if (!resp.ok) throw new Error("models failed");
            return (await resp.json()).models;
          }
          if (accountId === "probe-slow-body" || accountId === "probe-slow-url") {
            let chunkSent = false;
            const stream = new ReadableStream({
              async pull(controller) {
                if (chunkSent) return controller.close();
                chunkSent = true;
                await new Promise((r) => setTimeout(r, 40));
                controller.enqueue(new TextEncoder().encode('{"ping":true}'));
              },
            });
            if (accountId === "probe-slow-url") {
              await ctx.fetch("https://api.codex.test/backend-api/codex/responses", { method: "POST", headers: { "content-length": "999" }, body: stream, duplex: "half" });
            } else {
              await ctx.fetch(new Request("https://api.codex.test/backend-api/codex/responses", { method: "POST", body: stream, duplex: "half" }));
            }
            return ["ok"];
          }
          return ["gpt-6.3-astra", "gpt-6.2-sol"];
        },
        async resolveRequest(ctx, opts) {
          const list = (await ctx.secrets.get("accounts")) || [];
          const excluded = new Set(opts.excludeAccountIds || []);
          let acc = opts.accountId ? list.find((a) => a.id === opts.accountId) : (list.find((a) => a.isDefault && !excluded.has(a.id)) || list.find((a) => !excluded.has(a.id)));
          if (!acc) throw new Error("No available account");
          if (acc.slowResolveMs) await new Promise((r) => setTimeout(r, acc.slowResolveMs));
          if (opts.forceRefresh) {
            if (acc.failRefresh) throw new Error("refresh revoked");
            if (acc.slowRefreshMs) await new Promise((r) => setTimeout(r, acc.slowRefreshMs));
            if (!acc.noopRefresh) {
              acc = { ...acc, accessToken: acc.accessToken + "-refreshed-" + (acc.generation + 1), generation: acc.generation + 1 };
              await ctx.secrets.set("accounts", list.map((a) => (a.id === acc.id ? acc : a)));
            }
          }
          return {
            accountId: acc.id,
            generation: acc.generation,
            headers: { Authorization: "Bearer " + acc.accessToken, "ChatGPT-Account-Id": acc.id, "OpenAI-Beta": "responses=experimental" },
            secretTokens: [acc.accessToken, acc.refreshToken],
            ...(acc.noShape ? {} : {
              requestShape: {
                endpointPath: acc.badEndpoint || "/responses",
                systemAs: "instructions",
                defaultInstructions: "You are helpful.",
                omit: ["temperature", "max_output_tokens"],
                force: { store: false, stream: true },
              },
            }),
          };
        },
        classifyError(status) {
          if (status === 401) return "auth";
          if (status === 429) return "rate_limit";
          return "fatal";
        },
      },
    };
  `);

  // Unit check declarative requestShape and SSE aggregation helpers directly.
  const shaped = applyRequestShape(
    { model: "gpt-6.3-astra", temperature: 0.7, max_output_tokens: 100, input: [{ role: "system", content: "Stay brief." }, { role: "user", content: "Hi" }] },
    { systemAs: "instructions", omit: ["temperature", "max_output_tokens"], force: { store: false, stream: true } },
  );
  assert.deepEqual(shaped, {
    model: "gpt-6.3-astra",
    instructions: "Stay brief.",
    input: [{ role: "user", content: "Hi" }],
    store: false,
    stream: true,
  });
  const sseBody = `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r1", status: "completed", output: [] } })}\n\n`;
  const agg = await aggregateResponsesSse(new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } }));
  assert.equal(agg.status, 200);
  assert.equal((await agg.json() as { id: string }).id, "r1");

  // Fake upstream Codex endpoint tracking shaped payloads, 401 refresh, 429 failover, and secret echoing.
  const upstreamCalls: { url: string; auth: string; account: string; body: Record<string, unknown> }[] = [];
  let fail401Once = false;
  let rateLimitAcc1 = false;
  let echoSecretErr = false;
  let held: (() => Promise<Response>) | undefined;
  function holdNextResponse(status: 401 | 429) {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    held = async () => {
      held = undefined;
      entered.resolve();
      await release.promise;
      return new Response(status === 401 ? "unauthorized" : "rate limited", { status });
    };
    return { entered: entered.promise, release: release.resolve };
  }
  const codexFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const h = new Headers(init?.headers);
    const auth = h.get("authorization") ?? "";
    const account = h.get("chatgpt-account-id") ?? "";
    const ct = h.get("content-type") ?? "";
    if (url.endsWith("/models")) {
      return new Response(JSON.stringify({ models: ["fetched-via-override"] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/audio/transcriptions")) {
      assert.match(ct, /^multipart\/form-data;\s*boundary=/i);
      const raw = init?.body instanceof Uint8Array ? Buffer.from(init.body).toString("utf8") : String(init?.body ?? "");
      assert.match(raw, /name="file"/);
      return new Response(JSON.stringify({ text: "" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    upstreamCalls.push({ url, auth, account, body });
    if (echoSecretErr) {
      return new Response(JSON.stringify({ error: { message: `leaked ${auth}` } }), { status: 500, headers: { "content-type": "application/json" } });
    }
    if (held && account === "acc-1") return held();
    if (fail401Once) {
      fail401Once = false;
      return new Response("unauthorized", { status: 401 });
    }
    if (rateLimitAcc1 && account === "acc-1") {
      return new Response("rate limited", { status: 429 });
    }
    const respObj = {
      id: "resp-1",
      object: "response",
      created_at: 0,
      model: String(body.model ?? "gpt-6.3-astra"),
      status: "completed",
      output: [{ type: "message", id: "m1", status: "completed", role: "assistant", content: [{ type: "output_text", text: "OK", annotations: [] }] }],
      usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
    };
    const sse = `data: ${JSON.stringify({ type: "response.completed", response: respObj })}\n\n`;
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  const gamesPath = join(dir, "games.db");
  const modelsPath = join(dir, "models.json");
  const web = await startProgramWeb(t, { games: gamesPath, packs: packsDir, models: modelsPath }, { testFetch: codexFetch });

  // 1. Before consent: host plugin is listed in permissions (scope: "host") and NOT loaded in /start providerPlugins.
  const startBefore = (await web.get("/start")).body;
  assert.deepEqual(startBefore.providerPlugins, []);
  const perm = startBefore.permissions.find((p: { id: string }) => p.id === "test.codex");
  assert.equal(perm.scope, "host");
  assert.equal(perm.status, "untrusted");
  assert.equal(perm.provider.baseUrl, "https://api.codex.test/backend-api/codex");
  assert.equal(perm.hostPermissions.secrets, true);

  // 2. TOCTOU check: mutating plugin.json after reading digest causes grant to reject with 409 conflict.
  const staleDigest = perm.digest;
  writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify({ ...manifest, summary: { en: "Tampered summary" } }, null, 2));
  const staleGrant = await web.post("/permissions/grant", { id: "test.codex", digest: staleDigest, uses: [], slot: null, scope: "host" });
  assert.equal(staleGrant.status, 409);

  // 3. Re-read fresh digest and grant consent -> host plugin loads and appears in /start and GET /provider-plugins.
  const freshPerm = (await web.get("/permissions")).body.permissions.find((p: { id: string }) => p.id === "test.codex");
  assert.notEqual(freshPerm.digest, staleDigest);
  const granted = await web.post("/permissions/grant", { id: "test.codex", digest: freshPerm.digest, uses: [], slot: null, scope: "host" });
  assert.equal(granted.status, 200);
  const loadedList = (await web.get("/provider-plugins")).body.providerPlugins;
  assert.equal(loadedList.length, 1);
  assert.equal(loadedList[0].problem, undefined);
  assert.equal(loadedList[0].sourceId, "test.codex/codex");
  assert.equal(loadedList[0].ready, false);

  // validateHostProviderPack passes offline for the trusted host plugin, missing() rejects host plugins in worlds,
  // and checkPack reports a broken translation key only once (not twice).
  const loadedPacks = findPacks({ packs: packsDir });
  const packEntry = loadedPacks.plugins.get("test.codex")!;
  assert.deepEqual(await validateHostProviderPack(packEntry, gamesPath), []);
  assert.match(missing(loadedPacks, ["test.codex"]) ?? "", /host provider plugin/i);
  assert.equal(consent(snapshot(pluginDir, true).digest, [], undefined, "host").endsWith(":host"), true);

  const badTextDir = join(dir, "bad-host-texts");
  mkdirSync(join(badTextDir, "texts", "en"), { recursive: true });
  mkdirSync(join(badTextDir, "texts", "zh"), { recursive: true });
  writeFileSync(join(badTextDir, "plugin.json"), JSON.stringify({ ...manifest, id: "test.badtext" }));
  writeFileSync(join(badTextDir, "index.ts"), readFileSync(join(pluginDir, "index.ts")));
  writeFileSync(join(badTextDir, "texts", "en", "texts.json"), JSON.stringify({ ok: "OK" }));
  writeFileSync(join(badTextDir, "texts", "zh", "texts.json"), JSON.stringify({ ok: "好", extra_key: "多余" }));
  const badDigest = snapshot(badTextDir, true).digest;
  const trustPath = join(dir, "trusted.json");
  const curTrust = JSON.parse(readFileSync(trustPath, "utf8")) as Record<string, string>;
  writeFileSync(trustPath, JSON.stringify({ ...curTrust, "test.badtext": consent(badDigest, [], undefined, "host") }));
  const badCheck = await checkPack(findPacks({}, badTextDir), badTextDir, gamesPath);
  assert.equal(badCheck.problems.filter((m) => m.includes("extra_key")).length, 1, "checkPack must report host text error once");
  assert.ok(badCheck.problems.some((m) => /Expected host provider plugin export/.test(m)), "module export error must be collected alongside texts errors");
  writeFileSync(trustPath, JSON.stringify(curTrust));

  // 4. Import two accounts -> secrets saved strictly in 0600 plugin-secrets/test.codex.json, never in models.json.
  const token1 = "eyJhbGciOiJSUzI1NiJ9.acc1-secret-token-value";
  const token2 = "eyJhbGciOiJSUzI1NiJ9.acc2-secret-token-value";
  const imp1 = await web.post("/provider-plugins/test.codex/auth/complete", {
    method: "import",
    input: { rawJson: JSON.stringify({ id: "acc-1", label: "Primary", email: "one@example.test", accessToken: token1 }) },
  });
  assert.equal(imp1.status, 200);
  assert.equal(imp1.body.providerPlugins[0].ready, true);
  // Unsafe authorizeUrl (javascript:) is rejected, loopback rejects missing/wrong state without closing, and pollAuth scrubs stored secrets.
  const badUrlStart = await web.post("/provider-plugins/test.codex/auth/start", { method: "bad_url" });
  assert.equal(badUrlStart.status, 403);
  const lbStart = await web.post("/provider-plugins/test.codex/auth/start", { method: "loopback_probe" });
  assert.equal(lbStart.status, 200);
  if (lbStart.body.loopbackActive) {
    assert.equal((await fetch(`${lbStart.body.redirectUri}?code=evil`)).status, 400);
    assert.equal((await fetch(`${lbStart.body.redirectUri}?code=evil&state=wrong`)).status, 400);
    assert.equal((await fetch(`${lbStart.body.redirectUri}?code=good&state=st-probe-123`)).status, 200);
  }
  const pollFail = await web.post("/provider-plugins/test.codex/auth/poll", { method: "oauth", runId: "r-1" });
  assert.equal(pollFail.status, 200);
  assert.equal(pollFail.body.status, "failed");
  assert.doesNotMatch(String(pollFail.body.message), /acc1-secret/);
  const imp2 = await web.post("/provider-plugins/test.codex/auth/complete", {
    method: "import",
    input: { rawJson: JSON.stringify({ id: "acc-2", label: "Backup", email: "two@example.test", accessToken: token2 }) },
  });
  assert.equal(imp2.status, 200);
  const vaultPath = join(dir, "plugin-secrets", "test.codex.json");
  if (process.platform !== "win32") assert.equal(statSync(vaultPath).mode & 0o777, 0o600);

  // 5. Save type: "plugin" provider -> models.json & /start contain zero OAuth tokens; discoverModels works.
  const saved = await web.post("/models", {
    providers: [{ name: "codex", type: "plugin", plugin: "test.codex/codex" }],
    text: { default: "codex/gpt-6.3-astra" },
  });
  assert.equal(saved.status, 200);
  const modelsJsonText = readFileSync(modelsPath, "utf8");
  assert.doesNotMatch(modelsJsonText, /acc1-secret|acc2-secret/);
  assert.doesNotMatch(JSON.stringify((await web.get("/start")).body), /acc1-secret|acc2-secret/);

  const disc = await web.post("/models/discover", { provider: "codex", type: "plugin", plugin: "test.codex/codex" });
  assert.deepEqual([disc.status, disc.body], [200, { ok: true, models: ["gpt-6.3-astra", "gpt-6.2-sol"] }]);

  // 6. Test connection shapes request (instructions, store:false, stream:true, omits temperature/max_output_tokens) & aggregates SSE.
  const testOk = await web.post("/models/test", { provider: "codex", type: "plugin", plugin: "test.codex/codex", model: "gpt-6.3-astra" });
  assert.deepEqual([testOk.status, testOk.body.ok, testOk.body.diagnostics?.protocol, testOk.body.diagnostics?.usageReported], [200, true, "openai", true]);
  const firstCall = upstreamCalls.at(-1)!;
  assert.equal(firstCall.url, "https://api.codex.test/backend-api/codex/responses");
  assert.equal(firstCall.account, "acc-1");
  assert.equal(firstCall.body.store, false);
  assert.equal(firstCall.body.stream, true);
  assert.equal("temperature" in firstCall.body, false);
  assert.equal("max_output_tokens" in firstCall.body, false);
  assert.equal(typeof firstCall.body.instructions, "string");

  // 7. 401 refresh retry bumps generation and retries cleanly; 429 fails over to acc-2; upstream secret echo is scrubbed.
  fail401Once = true;
  const refreshed = await web.post("/models/test", { provider: "codex", type: "plugin", plugin: "test.codex/codex", model: "gpt-6.3-astra" });
  assert.deepEqual([refreshed.status, refreshed.body.ok], [200, true]);
  assert.match(upstreamCalls.at(-1)!.auth, /-refreshed-2$/);

  rateLimitAcc1 = true;
  const failover = await web.post("/models/test", { provider: "codex", type: "plugin", plugin: "test.codex/codex", model: "gpt-6.3-astra" });
  assert.deepEqual([failover.status, failover.body.ok], [200, true]);
  assert.equal(upstreamCalls.at(-1)!.account, "acc-2");
  rateLimitAcc1 = false;

  echoSecretErr = true;
  const scrubbedErr = await web.post("/models/test", { provider: "codex", type: "plugin", plugin: "test.codex/codex", model: "gpt-6.3-astra" });
  assert.equal(scrubbedErr.body.ok, false);
  assert.doesNotMatch(String(scrubbedErr.body.error), /acc1-secret|refreshed-2/);
  echoSecretErr = false;

  // 7b. Path-escaping endpointPath is rejected cleanly; failed refresh on 401 keeps body readable as HTTP 401 (never "Body is unusable").
  await web.post("/provider-plugins/test.codex/auth/complete", {
    method: "import",
    input: { rawJson: JSON.stringify({ id: "acc-bad-path", label: "BadPath", email: "bp@example.test", accessToken: "tok-bad-path-123456" }) },
  });
  const vaultData = JSON.parse(readFileSync(vaultPath, "utf8")) as { accounts: Record<string, unknown>[] };
  vaultData.accounts.find((a) => a.id === "acc-bad-path")!.badEndpoint = "/../../other-api";
  vaultData.accounts.find((a) => a.id === "acc-2")!.failRefresh = true;
  vaultData.accounts.find((a) => a.id === "acc-1")!.noShape = true;
  writeFileSync(vaultPath, JSON.stringify(vaultData));
  const pathEscape = await web.post("/models/test", { provider: "codex", type: "plugin", plugin: "test.codex/codex", account: "acc-bad-path", model: "gpt-6.3-astra" });
  assert.equal(pathEscape.body.ok, false);
  assert.match(String(pathEscape.body.error), /endpointPath|invalid/i);

  // OpenAI FormData multipart transcription through host provider transportFetch works cleanly.
  const transcribeOk = await web.post("/models/test", { provider: "codex", type: "plugin", plugin: "test.codex/codex", account: "acc-1", model: "gpt-4o-transcribe", kind: "transcribe" });
  assert.deepEqual([transcribeOk.status, transcribeOk.body], [200, { ok: true }]);

  fail401Once = true;
  const failedRefresh401 = await web.post("/models/test", { provider: "codex", type: "plugin", plugin: "test.codex/codex", account: "acc-2", model: "gpt-6.3-astra" });
  assert.equal(failedRefresh401.body.ok, false);
  assert.match(String(failedRefresh401.body.error), /HTTP 401/);
  assert.doesNotMatch(String(failedRefresh401.body.error), /unusable/i);

  // 8. Public mode refuses all host provider plugin endpoints.
  const pub = await startWeb(t, { public: await createPublicVisitors({ allowedModels: ["https://api.deepseek.com/v1"] }) });
  assert.equal((await pub.get("/provider-plugins")).status, 403);
  assert.equal((await pub.post("/provider-plugins/test.codex/auth/start", { method: "import" })).status, 403);
  assert.equal((await pub.post("/models", { type: "plugin", url: "https://api.codex.test", model: "m", apiKey: "k" })).status, 400);

  // 9. Hot reload drains in-flight 401 refresh and preserves its rotated token (generation 2 -> 3) before handing over.
  const preReloadVault = JSON.parse(readFileSync(vaultPath, "utf8")) as { accounts: Record<string, unknown>[] };
  const acc1Before = preReloadVault.accounts.find((a) => a.id === "acc-1")!;
  assert.equal(acc1Before.generation, 2);
  acc1Before.slowRefreshMs = 40;
  acc1Before.noShape = false;
  writeFileSync(vaultPath, JSON.stringify(preReloadVault));
  fail401Once = true;
  const inflightTest = web.post("/models/test", { provider: "codex", type: "plugin", plugin: "test.codex/codex", account: "acc-1", model: "gpt-6.3-astra" });
  await new Promise((r) => setTimeout(r, 15));
  const reloadDone = web.prog.providerPlugins!.reload(findPacks({ packs: packsDir }));
  const [resInflight] = await Promise.all([inflightTest, reloadDone]);
  assert.deepEqual([resInflight.status, resInflight.body.ok], [200, true]);
  const postReloadVault = JSON.parse(readFileSync(vaultPath, "utf8")) as { accounts: { id: string; generation: number; accessToken: string }[] };
  const acc1After = postReloadVault.accounts.find((a) => a.id === "acc-1")!;
  assert.equal(acc1After.generation, 3, "hot reload must drain and commit in-flight refresh instead of dropping it");
  assert.match(acc1After.accessToken, /-refreshed-3$/);
  const afterReloadTest = await web.post("/models/test", { provider: "codex", type: "plugin", plugin: "test.codex/codex", account: "acc-1", model: "gpt-6.3-astra" });
  assert.deepEqual([afterReloadTest.status, afterReloadTest.body.ok], [200, true]);
  assert.match(upstreamCalls.at(-1)!.auth, /-refreshed-3$/);

  // 9b. A pre-reload request that receives 429 AFTER reload completed must NOT failover/resolveRequest on the disposed instance.
  const rateLimited = holdNextResponse(429);
  const callsBefore429Reload = upstreamCalls.length;
  const stale429Req = web.post("/models/test", { provider: "codex", type: "plugin", plugin: "test.codex/codex", model: "gpt-6.3-astra" });
  await rateLimited.entered;
  await web.prog.providerPlugins!.reload(findPacks({ packs: packsDir }));
  rateLimited.release();
  const stale429Res = await stale429Req;
  assert.equal(stale429Res.body.ok, false);
  assert.equal(upstreamCalls.length, callsBefore429Reload + 1, "disposed instance must not attempt failover after 429");

  // 9c. Transport strips stale content-length on shaped JSON, and discoverModels forwards fetch override & abort signal.
  let seenCl: string | null = "unset";
  const trCheck = web.prog.providerPlugins!.resolveTransport("test.codex/codex", "acc-1", async (_u, init) => {
    seenCl = new Headers(init?.headers).get("content-length");
    return new Response(JSON.stringify({ id: "r", output: [] }), { status: 200, headers: { "content-type": "application/json" } });
  });
  await trCheck.fetch("https://api.codex.test/backend-api/codex/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": "5" },
    body: JSON.stringify({ model: "gpt-6.3-astra" }),
  });
  assert.equal(seenCl, null, "transportFetch must drop stale caller content-length after request shaping");

  const discOverride = await discoverModels(modelsPath, { provider: "codex", type: "plugin", plugin: "test.codex/codex", account: "probe-fetch" }, {
    fetch: codexFetch,
    providerPlugins: web.prog.providerPlugins,
  });
  assert.deepEqual(discOverride, { ok: true, models: ["fetched-via-override"] });
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  const discAborted = await discoverModels(modelsPath, { provider: "codex", type: "plugin", plugin: "test.codex/codex", account: "probe-fetch" }, {
    fetch: async (_u, init) => { init?.signal?.throwIfAborted(); return new Response("{}"); },
    signal: abortCtrl.signal,
    providerPlugins: web.prog.providerPlugins,
  });
  assert.equal(discAborted.ok, false);

  // 9d. Pre-reload request hitting 401 while the NEW instance holds refreshLocks must NOT reuse the new instance's refresh.
  const unauthorized = holdNextResponse(401);
  const stale401Req = web.post("/models/test", { provider: "codex", type: "plugin", plugin: "test.codex/codex", account: "acc-1", model: "gpt-6.3-astra" });
  await unauthorized.entered;
  await web.prog.providerPlugins!.reload(findPacks({ packs: packsDir }));
  fail401Once = true;
  const new401Req = web.post("/models/test", { provider: "codex", type: "plugin", plugin: "test.codex/codex", account: "acc-1", model: "gpt-6.3-astra" });
  await new Promise((r) => setTimeout(r, 15));
  unauthorized.release();
  const [stale401Res, new401Res] = await Promise.all([stale401Req, new401Req]);
  assert.equal(stale401Res.body.ok, false, "closing old instance must not piggyback on new instance refreshLocks");
  assert.deepEqual([new401Res.status, new401Res.body.ok], [200, true]);

  // 9e. Unloading while createScopedFetch buffers an async body (both Request and URL string forms) must block baseFetch.
  for (const probe of ["probe-slow-body", "probe-slow-url"] as const) {
    let blockedBaseFetchCalls = 0;
    const slowBodyDisc = web.prog.providerPlugins!.discoverModels("test.codex/codex", probe, {
      fetch: async () => { blockedBaseFetchCalls += 1; return new Response("{}"); },
    });
    await new Promise((r) => setTimeout(r, 15));
    await web.prog.providerPlugins!.reload(findPacks({ packs: packsDir }));
    const slowBodyRes = await slowBodyDisc;
    assert.equal(slowBodyRes.ok, false);
    assert.equal(blockedBaseFetchCalls, 0, `unloaded instance must not send HTTP request after async body buffering (${probe})`);
  }

  // 9f. A no-op forceRefresh that does not advance generation must NOT trigger a duplicate upstream request.
  const noopVault = JSON.parse(readFileSync(vaultPath, "utf8")) as { accounts: Record<string, unknown>[] };
  const acc2Noop = noopVault.accounts.find((a) => a.id === "acc-2")!;
  acc2Noop.failRefresh = false;
  acc2Noop.noopRefresh = true;
  writeFileSync(vaultPath, JSON.stringify(noopVault));
  const callsBeforeNoop = upstreamCalls.length;
  fail401Once = true;
  const noopRes = await web.post("/models/test", { provider: "codex", type: "plugin", plugin: "test.codex/codex", account: "acc-2", model: "gpt-6.3-astra" });
  assert.equal(noopRes.body.ok, false);
  assert.equal(upstreamCalls.length, callsBeforeNoop + 1, "no-op forceRefresh must not resend the same dead token");

  // 9g. Cross-generation concurrent 401: failedGen=2 waiting on failedGen=1's lock (which returns gen=2)
  // must NOT resend gen=2 and must advance to gen=3 via forceRefresh.
  const crossVault = JSON.parse(readFileSync(vaultPath, "utf8")) as { accounts: Record<string, unknown>[] };
  const acc2Cross = crossVault.accounts.find((a) => a.id === "acc-2")!;
  acc2Cross.noopRefresh = false;
  acc2Cross.generation = 1;
  acc2Cross.accessToken = "tok-cross-gen1";
  writeFileSync(vaultPath, JSON.stringify(crossVault));
  let releaseCrossA!: () => void;
  let releaseCrossB!: () => void;
  const gateCrossA = new Promise<void>((r) => { releaseCrossA = r; });
  const gateCrossB = new Promise<void>((r) => { releaseCrossB = r; });
  const crossAuths: string[] = [];
  const crossFetch: typeof fetch = async (_u, init) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    crossAuths.push(auth);
    if (auth === "Bearer tok-cross-gen1") { await gateCrossA; return new Response("unauth", { status: 401 }); }
    if (auth === "Bearer tok-cross-gen2" && crossAuths.filter((a) => a === auth).length === 1) { await gateCrossB; return new Response("unauth", { status: 401 }); }
    return new Response(JSON.stringify({ id: "r", output: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const trCross = web.prog.providerPlugins!.resolveTransport("test.codex/codex", "acc-2", crossFetch);
  const reqCrossA = trCross.fetch("https://api.codex.test/backend-api/codex/responses", { method: "POST", body: JSON.stringify({ model: "gpt-6.3-astra", stream: true }) });
  await new Promise((r) => setTimeout(r, 10));
  acc2Cross.generation = 2;
  acc2Cross.accessToken = "tok-cross-gen2";
  writeFileSync(vaultPath, JSON.stringify(crossVault));
  const reqCrossB = trCross.fetch("https://api.codex.test/backend-api/codex/responses", { method: "POST", body: JSON.stringify({ model: "gpt-6.3-astra", stream: true }) });
  await new Promise((r) => setTimeout(r, 10));
  acc2Cross.slowResolveMs = 25;
  writeFileSync(vaultPath, JSON.stringify(crossVault));
  releaseCrossA();
  await new Promise((r) => setTimeout(r, 5));
  releaseCrossB();
  const [resCrossA, resCrossB] = await Promise.all([reqCrossA, reqCrossB]);
  assert.deepEqual([resCrossA.status, resCrossB.status], [200, 200]);
  assert.ok(crossAuths.includes("Bearer tok-cross-gen2-refreshed-3"), "failedGen=2 waiter must advance to generation 3 instead of reusing failed generation 2");
  const finalCrossAcc2 = (JSON.parse(readFileSync(vaultPath, "utf8")) as { accounts: { id: string; generation: number }[] }).accounts.find((a) => a.id === "acc-2")!;
  assert.equal(finalCrossAcc2.generation, 3);

  const revoked = await web.post("/permissions/revoke", { id: "test.codex" });
  assert.equal(revoked.status, 200);
  assert.deepEqual((await web.get("/start")).body.providerPlugins, []);
});

test("synchronous host provider dispose throw does not abort remaining provider disposal or storage.close()", async (t) => {
  const dir = await tempDir(t, "covel-provider-dispose-");
  const packsDir = join(dir, "packs");
  const gamesPath = join(dir, "games.db");
  const modelsPath = join(dir, "models.json");
  const markerFile = join(dir, "disposed-second.txt");

  const mkPlugin = (id: string, providerId: string, disposeBody: string) => {
    const folder = join(packsDir, id.replace(".", "-"));
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "plugin.json"),
      JSON.stringify({
        id,
        scope: "host",
        title: { en: id },
        summary: { en: "Teardown test provider" },
        permissions: { http: [{ origin: "https://api.example.test", methods: ["POST"] }] },
        provider: {
          id: providerId,
          label: { en: id },
          protocol: "openai-responses",
          baseUrl: "https://api.example.test",
          capabilities: ["text"],
          defaultModels: ["test-model"],
        },
      }),
    );
    writeFileSync(
      join(folder, "index.ts"),
      `import { writeFileSync } from "node:fs";
export default {
  id: ${JSON.stringify(id)},
  provider: {
    id: ${JSON.stringify(providerId)},
    authMethods: [{ id: "import", kind: "import", labelKey: "import_label" }],
    async startAuth() { return { kind: "import" }; },
    async completeAuth() { return { ok: true }; },
    async listAccounts() { return []; },
    async listModels() { return ["test-model"]; },
    async resolveRequest() { throw new Error("unused"); },
    dispose() { ${disposeBody} },
  },
};
`,
    );
    return folder;
  };

  const p1Dir = mkPlugin("test.a-throws", "a", 'throw new Error("sync dispose boom");');
  const p2Dir = mkPlugin("test.b-runs", "b", `writeFileSync(${JSON.stringify(markerFile)}, "disposed");`);
  const packs = findPacks({ packs: packsDir });
  grantPermission(packs, gamesPath, { id: "test.a-throws", digest: snapshot(p1Dir, true).digest, uses: [], slot: null, scope: "host" });
  grantPermission(packs, gamesPath, { id: "test.b-runs", digest: snapshot(p2Dir, true).digest, uses: [], slot: null, scope: "host" });

  const prog = await createProgram({ games: gamesPath, models: modelsPath, packs: packsDir });
  const views = await prog.providerPlugins!.listViews("en");
  assert.deepEqual(views.map((v) => v.pluginId).sort(), ["test.a-throws", "test.b-runs"]);
  assert.deepEqual(views.map((v) => v.problem), [undefined, undefined]);

  await prog.close();
  assert.equal(readFileSync(markerFile, "utf8"), "disposed");
  assert.deepEqual(await prog.providerPlugins!.listViews("en"), []);
  // Verify SQLite storage was actually closed by confirming a subsequent kernel.list() fails.
  await assert.rejects(() => prog.kernel.list());
});
