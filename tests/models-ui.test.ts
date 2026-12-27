import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readBodyBuffer } from "../cli/host-io.ts";
import { describeModels, discoverModels, keysPathOf, readModelsConfig, readSavedKeys, saveModels, testModelConnection } from "../cli/models.ts";
import { models, parseModelRef, resolveProviderAuth, scrubKey } from "../plugins/models/index.ts";
import { createPublicVisitors } from "../web/visitors.ts";
import { startProgramWeb, startWeb, tempDir } from "./http-harness.ts";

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

  // Extra roles (author), params & prices survive partial saves and clear cleanly.
  const pPath = join(dir, "params.json");
  writeFileSync(pPath, JSON.stringify({ providers: { main: { url: "https://api.example.test/v1" } }, text: { default: "main/base", author: "main/author-1", judge: "main/judge-1" } }));
  const saved = saveModels(pPath, {
    providers: [{ name: "main", url: "https://api.example.test/v1" }],
    text: { default: "main/base", combat: "main/tactician", judge: "" },
    params: { default: { reasoningEffort: "low", maxOutputTokens: 2048, temperature: 0.7 }, combat: { reasoningEffort: "high", temperature: 0.2, stopSequences: ["DONE"] } },
    prices: { "main/base": { input: 0.5, cached: 0.1, output: 1.5 } },
  });
  assert.deepEqual([saved.text.author, saved.text.judge, saved.text.combat], ["main/author-1", undefined, "main/tactician"]);
  const partial = saveModels(pPath, { providers: [{ name: "main", url: "https://api.example.test/v1" }], text: { default: "main/base" } });
  assert.deepEqual([partial.text.combat, partial.params?.combat?.reasoningEffort, partial.prices?.["main/base"]?.output], ["main/tactician", "high", 1.5]);
  const cleared = saveModels(pPath, { providers: [{ name: "main", url: "https://api.example.test/v1" }], text: { default: "main/base", combat: "" }, params: { default: {}, combat: {} }, prices: {} });
  assert.deepEqual([cleared.text.combat, cleared.params, cleared.prices], [undefined, undefined, undefined]);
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
  assert.deepEqual(await testModelConnection(agPath, { provider: "claude", type: "anthropic", model: "claude-sonnet-4-5" }, { fetch: antFetch }), { ok: true });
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

test("discoverModels and POST /models/discover handle OpenAI/Anthropic/Google pagination, reject Vercel/redirects/URL-change key leaks, and deny public mode", async (t) => {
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
  assert.equal(rVercel.ok, false);

  const live = await startProgramWeb(t, { games: join(dir, "games.db"), models: modelsPath }, { testFetch: fakeFetch });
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
