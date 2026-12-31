import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel, definePlugin, main } from "#kernel";
import { decision } from "#contracts/decision";
import { model } from "#contracts/model";
import { readTexts } from "../cli/texts.ts";
import { createDebugStore, debugPlugin } from "../plugins/debug-jsonl/index.ts";
import {
  computeAutoCompactAtChars, defaultProviderUrls, effectiveCacheMode, estimateCost, inferCatalogProvider, lookupCatalogModel,
  models, modelsSchema, resolveModelPrice, resolveModelSpec, resolvePrice, testConnection,
} from "../plugins/models/index.ts";
import { pruneLitellmCatalog } from "../scripts/update-model-catalog.ts";
import narrator from "../plugins/narrator/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { tempDir } from "./http-harness.ts";

const chunk = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const anthropicEvent = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

process.env.TEST_KEY = "sk-test";

function setup(body: string | ((signal: AbortSignal) => Response | Promise<Response>), status = 200) {
  const requests: any[] = [];
  const plugin = models(
    { providers: { one: { url: "http://one.test/v1", key: "TEST_KEY" }, two: { url: "http://two.test/v1" } }, text: { default: "one/maker/large", judge: "two/small" } },
    {
      timeout: typeof body === "string" ? 50 : undefined,
      fetch: async (url, init) => {
        requests.push({ url, ...JSON.parse(String(init?.body)) });
        if (typeof body === "function") return body(init!.signal!);
        if (body === "silence") return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
        return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
      },
    },
  );
  const previews: string[] = [];
  const text = plugin.provides.get("model@1")!.methods.text!;
  const ask = (messages: unknown[], purpose = "test", signal = new AbortController().signal, timeoutMs?: number, maxTimeoutMs?: number) =>
    text({ purpose, timeoutMs, maxTimeoutMs, preview: true, messages, tools: [{ name: "combat@1/start", description: "d", input: { type: "object" } }] },
      { preview: async (part: string) => void previews.push(part), signal }) as Promise<any>;
  return { ask, requests, previews };
}

test("the model reports context rejection before output without disclosing the upstream body", async () => {
  for (const [status, error] of [
    [400, { code: "context_length_exceeded", message: "private details" }],
    [400, { type: "exceed_context_size_error", message: "private details" }],
    [422, { message: "Your input exceeds the context window of this model" }],
    [400, { message: "This request exceeds the available context size" }],
    [400, { message: "This model's maximum context length is 4096 tokens" }],
    [400, { message: "The input token count (8193) exceeds the maximum number of tokens allowed" }],
    [400, { message: "prompt is too long: private details" }],
    [413, { message: "private details" }],
    [400, { message: "unknown parameter: private details" }],
  ] as const) {
    const { ask, requests, previews } = setup(() => Response.json({ error }, { status }));
    await assert.rejects(ask([{ role: "user", text: "Go." }], "narrate"), (e: Error) => {
      assert.doesNotMatch(e.message, /private details/);
      assert.equal(e.message.includes("context length exceeded"), !error.message.startsWith("unknown"));
      return true;
    });
    assert.equal(requests.length, 1);
    assert.deepEqual(previews, []);
  }
  // Concise purposes ("compact", "judge", "suggest") with autoReasoning active must NOT trigger a duplicate
  // noAutoReasoning retry or poison autoReasoning on a context-limit HTTP 400.
  let compactCalls = 0;
  const compactCtx = setup(() =>
    ++compactCalls === 1
      ? Response.json({ error: { code: "context_length_exceeded", message: "private details" } }, { status: 400 })
      : new Response(chunk({ content: "Episode summary." }, "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
  );
  await assert.rejects(compactCtx.ask([{ role: "user", text: "Oversized excerpt" }], "compact"), /context length exceeded/);
  assert.equal(compactCtx.requests.length, 1);
  assert.equal(compactCtx.requests[0].reasoning_effort, "low");
  assert.equal((await compactCtx.ask([{ role: "user", text: "Shorter excerpt" }], "compact")).text, "Episode summary.");
  assert.equal(compactCtx.requests.length, 2);
  assert.equal(compactCtx.requests[1].reasoning_effort, "low");
  const input = "Is this prompt too long?";
  const detail = [{ input, msg: "Required field missing" }];
  const reason = "prompt is too long: 123 > 100";
  for (const body of [{ detail: reason }, { error: { message: "Bad request", detail: reason } }, { error: "Bad request", detail: reason }]) {
    const tooLong = setup(() => Response.json(body, { status: 422 }));
    await assert.rejects(tooLong.ask([{ role: "user", text: "Go" }], "narrate"), /context length exceeded/);
  }
  for (const body of [
    JSON.stringify({ detail }),
    JSON.stringify({ error: { message: "Unsupported parameter" }, detail }),
    JSON.stringify({ error: { message: `Unsupported input: ${input}` } }),
    `{"input":"${input}"`,
  ]) {
    const rejected = setup(() => new Response(body, { status: 422 }));
    await assert.rejects(rejected.ask([{ role: "user", text: input }], "narrate"), /request rejected \(HTTP 422\)/);
    assert.equal(rejected.requests.length, 1);
  }
  const coded = { code: "context_length_exceeded", message: "private details" };
  const typed = { type: "context_length_exceeded", message: "Input is too long: private details" };
  for (const [prefix, error, recover] of [
    ["", coded, true],
    ["", typed, true],
    ["", { type: "context_length_exceeded" }, true],
    ["", { type: "exceed_context_size_error" }, true],
    ["", { code: "context_window_exceeded" }, true],
    ["", { type: "invalid_request_error" }, false],
    ["", { type: "invalid_request_error", message: "request exceeds the available context size" }, true],
    ["", { type: "invalid_request_error", message: "invalid context size parameter" }, false],
    ["", { message: "prompt is too long: private details" }, true],
    ["", { code: "invalid_request_error", message: "maximum context length: private details" }, true],
    ["", { message: "connection lost: private details" }, false],
    [chunk({ content: "Visible" }), coded, false],
    [chunk({ content: "Visible" }), typed, false],
    [chunk({ reasoning_content: "Thinking" }), coded, false],
  ] as const) {
    const stream = setup(prefix + `data: ${JSON.stringify({ error })}\n\n`);
    await assert.rejects(stream.ask([{ role: "user", text: "Go." }], "narrate"), (e: Error) => {
      assert.doesNotMatch(e.message, /private details/);
      assert.equal(e.message.includes("context length exceeded"), recover);
      return true;
    });
    assert.equal(stream.requests.length, 1);
  }
});

test("first-token/idle timeouts and total caps cover retries, thinking streams, and narration independently", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const messages = [{ role: "user", text: "Look around." }];
  const streams: { signal: AbortSignal; stream: ReadableStreamDefaultController<Uint8Array> }[] = [];
  const { ask, requests, previews } = setup((signal) => {
    if (requests.length === 1) {
      t.mock.timers.tick(2_000);
      return new Response("Unsupported reasoning", { status: 400 });
    }
    return new Response(new ReadableStream({
      start(stream) {
        streams.push({ signal, stream });
        signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
      },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  // [0] suggest: 2s retry + no tokens -> aborts at 12s first-token timeout.
  const silentSuggest = assert.rejects(ask(messages, "suggest"), /request timed out/);
  await flush();
  // [1] suggest: streams reasoning/text past 12s -> succeeds within 60s total cap.
  const streamingSuggest = ask(messages, "suggest");
  await flush();
  // [2] judge: custom 9s idle + 20s total cap -> refreshes on reasoning, aborts at 20s total cap.
  const cappedJudge = assert.rejects(ask(messages, "judge", undefined, 9_000, 20_000), /request timed out/);
  await flush();
  // [3] narrate: unaffected by short suggest/judge timeouts.
  const narration = ask(messages, "narrate");
  await flush();
  assert.equal(streams.length, 4);

  t.mock.timers.tick(8_000);
  // Empty reasoning/text keepalive deltas must not reset the first-token timeout.
  streams[0]!.stream.enqueue(Buffer.from(chunk({ reasoning_content: "" })));
  streams[1]!.stream.enqueue(Buffer.from(chunk({ reasoning_content: "Thinking..." })));
  streams[2]!.stream.enqueue(Buffer.from(chunk({ reasoning_content: "Checking..." })));
  await flush();
  assert.deepEqual(streams.map(({ signal }) => signal.aborted), [false, false, false, false]);

  // At t=12s (2s retry + 10s silent), silentSuggest hits its 12s first-token timeout.
  t.mock.timers.tick(2_000);
  assert.deepEqual(streams.map(({ signal }) => signal.aborted), [true, false, false, false]);

  // Keep streamingSuggest and cappedJudge alive past their initial idle windows (12s / 9s).
  t.mock.timers.tick(6_000);
  streams[1]!.stream.enqueue(Buffer.from(chunk({ content: "Check the door." }, "stop") + "data: [DONE]\n\n"));
  streams[1]!.stream.close();
  streams[2]!.stream.enqueue(Buffer.from(chunk({ reasoning_content: "Still checking..." })));
  await flush();
  assert.deepEqual(previews, ["Check the door."]);
  assert.equal((await streamingSuggest).text, "Check the door.");
  assert.equal(streams[2]!.signal.aborted, false);

  // At 20s elapsed for cappedJudge (8 + 2 + 6 + 4), total maxTimeoutMs aborts it even while streaming.
  t.mock.timers.tick(4_000);
  assert.deepEqual(streams.map(({ signal }) => signal.aborted), [true, false, true, false]);
  await cappedJudge;
  streams[3]!.stream.enqueue(Buffer.from(chunk({ content: "Dusk." }, "stop") + "data: [DONE]\n\n"));
  streams[3]!.stream.close();
  await silentSuggest;
  assert.equal((await narration).text, "Dusk.");
  assert.equal(requests.length, 5);
});

test("streaming, tool round-trip, purpose routing, generation params, prices, and config validation", async () => {
  const { ask, requests, previews } = setup(
    chunk({ role: "assistant", reasoning_content: "hmm" }) + chunk({ content: "Look " }) + chunk({ content: "out!" }) +
    chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "combat_1_start", arguments: '{"hp":3}' } }] }) +
    chunk({}, "tool_calls") + "data: [DONE]\n\n",
  );
  const { text, toolCalls } = await ask([{ role: "system", text: "rules" }, { role: "user", text: "hi" }]);
  assert.deepEqual(previews, ["Look ", "out!"]);
  assert.equal(text, "Look out!");
  assert.deepEqual(toolCalls, [{ name: "combat@1/start", input: { hp: 3 } }]);
  assert.deepEqual(requests[0].messages, [{ role: "system", content: "rules" }, { role: "user", content: "hi" }]);
  assert.equal(requests[0].tools[0].function.name, "combat_1_start");

  // Purpose routing.
  const routed = setup(chunk({ content: "yes" }, "stop") + "data: [DONE]\n\n");
  assert.equal((await routed.ask([{ role: "user", text: "hi" }], "judge")).model, "two/small");
  assert.equal((await routed.ask([{ role: "user", text: "hi" }])).model, "one/maker/large");
  assert.deepEqual(routed.requests.map((r) => [r.url, r.model]), [
    ["http://two.test/v1/chat/completions", "small"],
    ["http://one.test/v1/chat/completions", "maker/large"],
  ]);

  // Generation parameters merge default + per-task overrides and omit provider-default reasoning.
  const paramReqs: any[] = [];
  const paramPlugin = models(
    {
      providers: { one: { url: "http://one.test/v1", key: "TEST_KEY" }, two: { url: "http://two.test/v1" } },
      text: { default: "one/base", judge: "two/fast", combat: "two/tactician" },
      params: {
        default: { reasoningEffort: "medium", maxOutputTokens: 2048, temperature: 0.8, topP: 0.95, presencePenalty: 0.2, frequencyPenalty: 0.1, seed: 42, stopSequences: ["END"] },
        judge: { reasoningEffort: "none", temperature: 0.1, maxOutputTokens: 512 },
        combat: { reasoningEffort: "provider-default", temperature: 0.3 },
      },
    },
    { fetch: async (url, init) => { paramReqs.push({ url, ...JSON.parse(String(init?.body)) }); return new Response(chunk({ content: "ok" }, "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }); } },
  );
  const pAsk = (purpose: string) => paramPlugin.provides.get("model@1")!.methods.text!({ purpose, preview: false, messages: [{ role: "user", text: "hi" }], tools: [] }, { preview: async () => {}, signal: new AbortController().signal });
  for (const p of ["narrate", "judge", "combat"]) await pAsk(p);
  assert.deepEqual([paramReqs[0].model, paramReqs[0].reasoning_effort, paramReqs[0].max_tokens, paramReqs[0].temperature, paramReqs[0].top_p, paramReqs[0].presence_penalty, paramReqs[0].frequency_penalty, paramReqs[0].seed, paramReqs[0].stop], ["base", "medium", 2048, 0.8, 0.95, 0.2, 0.1, 42, ["END"]]);
  assert.deepEqual([paramReqs[1].model, paramReqs[1].reasoning_effort, paramReqs[1].max_tokens, paramReqs[1].temperature, paramReqs[1].seed], ["fast", "none", 512, 0.1, 42]);
  assert.equal("reasoning_effort" in paramReqs[2], false);
  assert.deepEqual([paramReqs[2].model, paramReqs[2].temperature, paramReqs[2].max_tokens], ["tactician", 0.3, 2048]);

  // Prices & cost estimation (no double-counting cache) + config validation.
  const cfg = { prices: { "one/maker/large": { input: 2, cached: 0.5, output: 8 }, small: { input: 0.4, output: 1.2 } } };
  assert.deepEqual(resolvePrice(cfg, "one/maker/large"), { input: 2, cached: 0.5, output: 8 });
  assert.deepEqual(resolvePrice(cfg, "two/small"), { input: 0.4, output: 1.2 });
  assert.equal(resolvePrice(cfg, "two/unknown"), undefined);
  assert.equal(estimateCost(cfg, "two/unknown", { input: 1000, cached: 0, output: 500 }), undefined);
  assert.ok(Math.abs((estimateCost(cfg, "one/maker/large", { input: 1_000_000, cached: 400_000, output: 500_000 }) ?? 0) - 5.4) < 1e-9);
  assert.ok(Math.abs((estimateCost(cfg, "two/small", { input: 1_000_000, cached: 500_000, output: 1_000_000 }) ?? 0) - 1.6) < 1e-9);
  assert.throws(() => models({ providers: { one: { url: "http://one.test/v1", key: "COVEL_NO_SUCH_KEY" } }, text: { default: "one/m" } }), /COVEL_NO_SUCH_KEY/);
  assert.throws(() => models({ providers: {}, text: { default: "one/m" } }), /known provider/);
});

test("error mapping, key-fragment scrubbing, prose preservation, retries, cancellation, and GatewayError 5xx", async (t) => {
  const key = "lantern-secret-9876";
  process.env.COVEL_TEST_FRAGMENT_KEY = key;
  process.env.TEST_VC_RETRY_KEY = "vck-retry-test-key";
  t.after(() => { delete process.env.COVEL_TEST_FRAGMENT_KEY; delete process.env.TEST_VC_RETRY_KEY; });

  // Truncated response, silence timeout, retries before output, non-retryable after output & refusals, abort.
  await assert.rejects(setup(chunk({ content: "They reach" }, "length") + "data: [DONE]\n\n").ask([{ role: "user", text: "hi" }]), /stopped in the middle/);
  await assert.rejects(setup("silence").ask([{ role: "user", text: "hi" }]), /failed/);

  let tries = 0;
  const retried = setup(() => (++tries === 1 ? (() => { throw new TypeError("fetch failed"); })() : tries === 2 ? new Response("busy", { status: 408 }) : new Response(chunk({ content: "Yes." }, "stop") + "data: [DONE]\n\n")));
  assert.equal((await retried.ask([{ role: "user", text: "hi" }])).text, "Yes.");
  assert.equal(retried.requests.length, 3);

  for (const status of [401, 402, 403, 429, 503]) {
    const r = setup(() => new Response("refused", { status, headers: status === 503 ? { "cf-mitigated": "challenge" } : {} }));
    await assert.rejects(r.ask([{ role: "user", text: "hi" }]), { retryable: false });
    assert.equal(r.requests.length, 1);
  }
  const ac = new AbortController();
  const ab = setup(() => new Response("busy", { status: 503 }));
  const timer = setTimeout(() => ac.abort(), 50);
  await assert.rejects(ab.ask([{ role: "user", text: "hi" }], "test", ac.signal));
  clearTimeout(timer);
  assert.deepEqual([ac.signal.aborted, ab.requests.length], [true, 1]);

  const midDrop = setup(() => new Response(new ReadableStream({
    start(s) { s.enqueue(new TextEncoder().encode(chunk({ content: "First." }))); setTimeout(() => s.error(new TypeError("terminated")), 50); },
  })));
  await assert.rejects(midDrop.ask([{ role: "user", text: "hi" }]), { retryable: false });
  assert.deepEqual([midDrop.previews, midDrop.requests.length], [["First."], 1]);

  // 4-char key fragment never leaks in testConnection, models().text, SSE errors, or raw debug JSONL.
  for (const [status, headers, expected] of [
    [401, {}, "authentication failed (HTTP 401)"],
    [403, {}, "access forbidden (HTTP 403)"],
    [429, {}, "rate limited (HTTP 429)"],
    [503, {}, "upstream server error (HTTP 503)"],
    [503, { "cf-mitigated": "challenge" }, "blocked by challenge (HTTP 503)"],
  ] as const) {
    const conn = await testConnection({
      provider: "one", model: "m", url: "http://one.test/v1", apiKey: key,
      fetch: async () => new Response(JSON.stringify({ error: { message: `bad ...9876 status ${status}` } }), { status, headers: { "content-type": "application/json", ...headers } }),
    });
    assert.deepEqual(conn, { ok: false, error: expected });
    if (status !== 503 || "cf-mitigated" in headers) {
      const p = models({ providers: { one: { url: "http://one.test/v1", key: "COVEL_TEST_FRAGMENT_KEY" } }, text: { default: "one/m" } },
        { fetch: async () => new Response(JSON.stringify({ error: { message: `bad ...9876 status ${status}` } }), { status, headers: { "content-type": "application/json", ...headers } }) });
      await assert.rejects(p.provides.get("model@1")!.methods.text!({ purpose: "narrate", preview: false, messages: [{ role: "user", text: "hi" }], tools: [] }, { preview: async () => {}, signal: new AbortController().signal }),
        (e: { message?: string; retryable?: boolean }) => (e.message ?? "").includes(expected) && !(e.message ?? "").includes("9876") && e.retryable === false);
    }
  }
  assert.deepEqual(await testConnection({ provider: "one", model: "m", url: "http://one.test/v1", apiKey: key, fetch: async () => { throw new TypeError("fetch failed"); } }), { ok: false, error: "network error" });
  assert.deepEqual(await testConnection({ provider: "one", model: "m", url: "http://one.test/v1", apiKey: key, timeout: 25, fetch: async (_u, i) => new Promise((_, r) => i?.signal?.addEventListener("abort", () => r(i.signal!.reason), { once: true })) }), { ok: false, error: "request timed out" });

  // Debug JSONL trace on 401 has HTTP 401 and zero 9876 fragment.
  const dir = await tempDir(t, "covel-debug-401-");
  const tracePath = join(dir, "trace.jsonl");
  const k = createKernel({
    texts: { "official.narrator": readTexts(join(import.meta.dirname, "../plugins/narrator/texts")) },
    plugins: [
      storageMemory(), debugPlugin(createDebugStore({ tracePath })),
      models({ providers: { one: { url: "http://one.test/v1", key: "COVEL_TEST_FRAGMENT_KEY" } }, text: { default: "one/m" } },
        { fetch: async () => new Response(JSON.stringify({ error: { message: "Invalid key ending in 9876" } }), { status: 401, headers: { "content-type": "application/json" } }) }),
      narrator,
    ],
  });
  const g = await k.create({ id: "frag", main: "official.narrator", plugins: ["official.narrator"], language: "en", settings: { "official.narrator": { world: "Harbour." } }, origin: { world: "test" } });
  const turn = await g.call("main@1/respond", { text: "Look." });
  assert.equal(!turn.ok && turn.error.code === "unavailable" && turn.error.retryable === false, true);
  assert.doesNotMatch(readFileSync(tracePath, "utf8"), /9876|Invalid key|lantern-secret/);

  // SSE mid-stream error scrubs 9876; normal story prose keeps "lantern" & "9876" while scrubbing split full key & tool args.
  const sseErrP = models({ providers: { one: { url: "http://one.test/v1", key: "COVEL_TEST_FRAGMENT_KEY" } }, text: { default: "one/m" } },
    { fetch: async () => new Response(`data: ${JSON.stringify({ error: { message: "stream rejected ...9876" } })}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } }) });
  await assert.rejects(sseErrP.provides.get("model@1")!.methods.text!({ purpose: "narrate", preview: true, messages: [{ role: "user", text: "hi" }], tools: [] }, { preview: async () => {}, signal: new AbortController().signal }),
    (e: { message?: string; retryable?: boolean }) => /provider stream error/.test(e.message ?? "") && !(e.message ?? "").includes("9876") && e.retryable === false);

  const proseP = models({ providers: { one: { url: "http://one.test/v1", key: "COVEL_TEST_FRAGMENT_KEY" } }, text: { default: "one/m" } }, {
    fetch: async () => new Response(
      chunk({ role: "assistant", content: "The lanter" }) + chunk({ content: "n glows at pier 9876; full lanter" }) + chunk({ content: "n-secret-9876 stays hidden." }) +
      chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "log_note", arguments: JSON.stringify({ note: "lantern 9876 and lantern-secret-9876" }) } }] }) +
      chunk({}, "tool_calls") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  const prosePreviews: string[] = [];
  const proseRes = (await proseP.provides.get("model@1")!.methods.text!(
    { purpose: "narrate", preview: true, messages: [{ role: "user", text: "hi" }], tools: [{ name: "log_note", description: "d", input: { type: "object", properties: { note: { type: "string" } } } }] },
    { preview: async (p: string) => void prosePreviews.push(p), signal: new AbortController().signal },
  )) as { text: string; toolCalls: { input: { note: string } }[] };
  assert.equal(prosePreviews.join(""), "The lantern glows at pier 9876; full *** stays hidden.");
  assert.equal(proseRes.text, "The lantern glows at pier 9876; full *** stays hidden.");
  assert.equal(proseRes.toolCalls[0]?.input.note, "lantern 9876 and ***");

  // Wrapped Vercel GatewayError 5xx is retryable while 401/CF-challenge are not; streaming retries transient 503.
  const makeVc = (fetchImpl: typeof fetch) => models({ providers: { vc: { type: "vercel", key: "TEST_VC_RETRY_KEY" } }, text: { default: "vc/openai/gpt-4o", decision: "vc/typesafe-ai/jev" } }, { fetch: fetchImpl });
  const decCaller = definePlugin({ id: "test.dec", uses: { decision } }).provide(main, {
    takeOver: async () => null, async respond(_, ctx) { await ctx.use.decision.decide({ state: "check", questions: { ok: { type: "boolean", instructions: "ok?" } } }); return null; },
  });
  for (const [label, status, headers, retryable] of [
    ["503", 503, { "content-type": "application/json" }, true],
    ["401", 401, { "content-type": "application/json" }, false],
    ["cf", 503, { "content-type": "text/html", "cf-mitigated": "challenge" }, false],
  ] as const) {
    const kg = await createKernel({ plugins: [storageMemory(), makeVc(async () => new Response(JSON.stringify({ error: { message: label, type: "err" } }), { status, headers })), decCaller] })
      .create({ id: `g-${label}`, main: "test.dec", plugins: ["test.dec"] });
    const res = await kg.call("main@1/respond", { text: "go" });
    assert.equal(!res.ok && res.error.retryable === retryable, true, label);
  }
  let attempts = 0;
  const txtCaller = definePlugin({ id: "test.txt", uses: { model } }).provide(main, {
    takeOver: async () => null, async respond(_, ctx) { await ctx.show({ type: "text", text: (await ctx.use.model.text({ purpose: "narrate", messages: [{ role: "user", text: "hi" }], tools: [], preview: false })).text }); return null; },
  });
  const retryG = await createKernel({
    plugins: [storageMemory(), makeVc(async () => {
      if (++attempts === 1) return new Response(JSON.stringify({ error: { message: "transient", type: "internal_server_error" } }), { status: 503, headers: { "content-type": "application/json" } });
      return new Response(['data: {"type":"stream-start","warnings":[]}', 'data: {"type":"text-start","id":"t1"}', 'data: {"type":"text-delta","id":"t1","delta":"Recovered."}', 'data: {"type":"text-end","id":"t1"}', 'data: {"type":"finish","finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":5},"outputTokens":{"total":2}}}', "data: [DONE]"].join("\n\n") + "\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    }), txtCaller],
  }).create({ id: "g-retry", main: "test.txt", plugins: ["test.txt"] });
  assert.equal((await retryG.call("main@1/respond", { text: "go" })).ok, true);
  assert.equal(attempts, 2);
});

test("anthropic and google providers route natively, stream text/tools/cache, and isolate ambient keys", async (t) => {
  const antKey = "ant-secret-1234567890", googKey = "goog-secret-9876543210";
  process.env.TEST_ANT_KEY = antKey;
  process.env.TEST_GOOG_KEY = googKey;
  process.env.ANTHROPIC_API_KEY = "ambient-anthropic-must-not-leak";
  process.env.ANTHROPIC_BASE_URL = "https://ambient.invalid/v1";
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "ambient-google-must-not-leak";
  t.after(() => {
    delete process.env.TEST_ANT_KEY; delete process.env.TEST_GOOG_KEY;
    delete process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_BASE_URL; delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  });

  // Anthropic.
  const antSeen: { url: string; headers: Headers; body: any }[] = [];
  const antSse =
    anthropicEvent("message_start", { type: "message_start", message: { id: "msg_1", model: "claude-sonnet-4-5", role: "assistant", usage: { input_tokens: 100, cache_read_input_tokens: 40 }, content: [] } }) +
    anthropicEvent("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
    anthropicEvent("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } }) +
    anthropicEvent("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world!" } }) +
    anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }) +
    anthropicEvent("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "combat_1_start", input: {} } }) +
    anthropicEvent("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"hp":5}' } }) +
    anthropicEvent("content_block_stop", { type: "content_block_stop", index: 1 }) +
    anthropicEvent("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } }) +
    anthropicEvent("message_stop", { type: "message_stop" });
  const antP = models(
    { providers: { claude: { type: "anthropic", key: "TEST_ANT_KEY" }, noKey: { type: "anthropic", url: "http://proxy.test/v1" } }, text: { default: "claude/claude-sonnet-4-5", judge: "noKey/claude-haiku-4-5" }, params: { default: { maxOutputTokens: 256, temperature: 0.6 } } },
    { fetch: async (u, i) => { antSeen.push({ url: String(u), headers: new Headers(i?.headers), body: JSON.parse(String(i?.body)) }); return new Response(antSse, { status: 200, headers: { "content-type": "text/event-stream" } }); } },
  );
  const antPreviews: string[] = [];
  const antRes = (await antP.provides.get("model@1")!.methods.text!(
    { purpose: "narrate", preview: true, messages: [{ role: "system", text: "Be brief." }, { role: "user", text: "Hi" }], tools: [{ name: "combat@1/start", description: "Start", input: { type: "object", properties: { hp: { type: "integer" } } } }] },
    { preview: async (p: string) => void antPreviews.push(p), signal: new AbortController().signal },
  )) as any;
  assert.deepEqual([antSeen[0]!.url, antSeen[0]!.headers.get("x-api-key"), antSeen[0]!.body.max_tokens, antRes.text, antRes.usage.cached, antRes.usage.output], [`${defaultProviderUrls.anthropic}/messages`, antKey, 256, "Hello world!", 40, 12]);
  assert.deepEqual([antPreviews, antRes.toolCalls], [["Hello ", "world!"], [{ name: "combat@1/start", input: { hp: 5 } }]]);
  await antP.provides.get("model@1")!.methods.text!({ purpose: "judge", preview: false, messages: [{ role: "user", text: "Hi" }], tools: [] }, { preview: async () => {}, signal: new AbortController().signal });
  assert.deepEqual([antSeen[1]!.url, antSeen[1]!.headers.get("x-api-key")], ["http://proxy.test/v1/messages", ""]);

  let antTestUrl = "";
  const antConn = await testConnection({ provider: "claude", type: "anthropic", model: "claude-sonnet-4-5", apiKey: antKey, fetch: async (u) => { antTestUrl = String(u); return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: `bad ${antKey}` } }), { status: 401, headers: { "content-type": "application/json" } }); } });
  assert.equal(antTestUrl, `${defaultProviderUrls.anthropic}/messages`);
  assert.equal(!antConn.ok && !/ant-se|567890/.test(antConn.error), true);

  // Google.
  const gSeen: { url: string; headers: Headers; body: any }[] = [];
  const gSse = `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Storm " }] } }] })}\n\ndata: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ahead." }, { functionCall: { name: "combat_1_start", args: { hp: 7 } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 50, candidatesTokenCount: 15 } })}\n\n`;
  const gP = models(
    { providers: { gem: { type: "google", key: "TEST_GOOG_KEY" }, custom: { type: "google", url: "http://gem-proxy.test/v1beta" } }, text: { default: "gem/gemini-2.5-flash", judge: "custom/gemini-2.5-flash" }, params: { default: { maxOutputTokens: 512, temperature: 0.4, topK: 32 } } },
    { fetch: async (u, i) => { gSeen.push({ url: String(u), headers: new Headers(i?.headers), body: JSON.parse(String(i?.body)) }); return new Response(gSse, { status: 200, headers: { "content-type": "text/event-stream" } }); } },
  );
  const gPreviews: string[] = [];
  const gRes = (await gP.provides.get("model@1")!.methods.text!(
    { purpose: "narrate", preview: true, messages: [{ role: "system", text: "Narrate." }, { role: "user", text: "Go" }], tools: [{ name: "combat@1/start", description: "Start", input: { type: "object", properties: { hp: { type: "integer" } } } }] },
    { preview: async (p: string) => void gPreviews.push(p), signal: new AbortController().signal },
  )) as any;
  assert.deepEqual([gSeen[0]!.url, gSeen[0]!.headers.get("x-goog-api-key"), gSeen[0]!.body.generationConfig.topK, gRes.text, gRes.usage.cached], [`${defaultProviderUrls.google}/models/gemini-2.5-flash:streamGenerateContent?alt=sse`, googKey, 32, "Storm ahead.", 50]);
  assert.deepEqual([gPreviews, gRes.toolCalls], [["Storm ", "ahead."], [{ name: "combat@1/start", input: { hp: 7 } }]]);
  await gP.provides.get("model@1")!.methods.text!({ purpose: "judge", preview: false, messages: [{ role: "user", text: "Go" }], tools: [] }, { preview: async () => {}, signal: new AbortController().signal });
  assert.deepEqual([gSeen[1]!.url, gSeen[1]!.headers.get("x-goog-api-key")], ["http://gem-proxy.test/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse", ""]);

  let gTestUrl = "";
  const gOk = await testConnection({ provider: "gem", type: "google", model: "gemini-2.5-flash", apiKey: googKey, fetch: async (u) => { gTestUrl = String(u); return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1 } }), { status: 200, headers: { "content-type": "application/json" } }); } });
  assert.deepEqual([gTestUrl, gOk], [`${defaultProviderUrls.google}/models/gemini-2.5-flash:generateContent`, { ok: true, diagnostics: { protocol: "google", cacheMode: "implicit", usageReported: true, cacheReported: false } }]);
  assert.equal(modelsSchema.safeParse({ providers: { o: { type: "openai-compatible" } }, text: { default: "o/m" } }).success, false);
  assert.equal(modelsSchema.safeParse({ providers: { a: { type: "anthropic" }, g: { type: "google" } }, text: { default: "a/m" } }).success, true);
});

test("reasoning-delta streams only when preview=true, scrubs keys, caps at 16KB, and never pollutes text", async (t) => {
  const key = "reason-secret-key-554433";
  process.env.COVEL_TEST_REASON_KEY = key;
  t.after(() => { delete process.env.COVEL_TEST_REASON_KEY; });

  const streamedHook: string[] = [], streamedSink: string[] = [], previews: string[] = [];
  const plugin = models(
    { providers: { one: { url: "http://one.test/v1", key: "COVEL_TEST_REASON_KEY" } }, text: { default: "one/m" } },
    {
      onReasoning: (part) => streamedHook.push(part),
      fetch: async () => new Response(
        chunk({ role: "assistant", reasoning_content: "Plan: check reason-sec" }) + chunk({ reasoning_content: "ret-key-554433 then act. " }) +
        chunk({ reasoning_content: "x".repeat(20_000) }) + chunk({ content: "The door opens." }, "stop") + "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    },
  );
  const textFn = plugin.provides.get("model@1")!.methods.text!;
  const res = (await textFn(
    { purpose: "narrate", preview: true, messages: [{ role: "user", text: "Open it" }], tools: [] },
    { preview: async (p: string) => void previews.push(p), emit: async (k: string, d: unknown) => { if (k === "reasoning") streamedSink.push(String(d)); }, signal: new AbortController().signal },
  )) as { text: string; reasoning?: string };
  assert.deepEqual([res.text, previews, res.reasoning?.length], ["The door opens.", ["The door opens."], 16_384]);
  assert.ok(res.reasoning!.startsWith("Plan: check *** then act. ") && !res.reasoning!.includes(key));
  assert.deepEqual([streamedSink.join(""), streamedHook.join("")], [res.reasoning, res.reasoning]);

  streamedHook.length = 0; streamedSink.length = 0;
  const silent = (await textFn(
    { purpose: "judge", preview: false, messages: [{ role: "user", text: "Judge" }], tools: [] },
    { preview: async () => {}, emit: async (k: string, d: unknown) => { if (k === "reasoning") streamedSink.push(String(d)); }, signal: new AbortController().signal },
  )) as { text: string; reasoning?: string };
  assert.deepEqual([silent.text, silent.reasoning?.length, streamedSink, streamedHook], ["The door opens.", 16_384, [], []]);

  // Idle timeout extends while chunks keep arriving; toolChoice passes through; judge auto-low-reasoning degrades cleanly on 400.
  const idleP = models(
    { providers: { one: { url: "http://one.test/v1", key: "TEST_KEY" } }, text: { default: "one/m" } },
    { timeout: 45, fetch: async () => new Response(new ReadableStream({
      async start(s) {
        for (const word of ["Keep ", "going ", "now."]) {
          await new Promise((r) => setTimeout(r, 20));
          s.enqueue(new TextEncoder().encode(chunk({ content: word })));
        }
        s.enqueue(new TextEncoder().encode(chunk({}, "stop") + "data: [DONE]\n\n"));
        s.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }) },
  );
  const idleRes = (await idleP.provides.get("model@1")!.methods.text!({ purpose: "narrate", preview: false, messages: [{ role: "user", text: "hi" }], tools: [] }, { preview: async () => {}, signal: new AbortController().signal })) as { text: string };
  assert.equal(idleRes.text, "Keep going now.");

  const choiceBodies: any[] = [];
  const choiceP = models(
    { providers: { one: { url: "http://one.test/v1", key: "TEST_KEY" } }, text: { default: "one/m" } },
    {
      fetch: async (_u, init) => {
        const b = JSON.parse(String(init?.body));
        choiceBodies.push(b);
        if (b.reasoning_effort === "low") return new Response(JSON.stringify({ error: { message: "unsupported" } }), { status: 400, headers: { "content-type": "application/json" } });
        if (b.tool_choice) {
          return new Response(
            chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "combat_1_start", arguments: "{}" } }] }) + chunk({}, "tool_calls") + "data: [DONE]\n\n",
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(chunk({ content: "none" }, "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  );
  const cText = choiceP.provides.get("model@1")!.methods.text!;
  await cText({ purpose: "narrate", preview: false, messages: [{ role: "user", text: "go" }], tools: [{ name: "combat@1/start", description: "d", input: { type: "object" } }], toolChoice: { tool: "combat@1/start" } }, { preview: async () => {}, signal: new AbortController().signal });
  assert.deepEqual(choiceBodies[0].tool_choice, { type: "function", function: { name: "combat_1_start" } });
  await cText({ purpose: "judge", preview: false, messages: [{ role: "user", text: "judge" }], tools: [] }, { preview: async () => {}, signal: new AbortController().signal });
  await cText({ purpose: "judge", preview: false, messages: [{ role: "user", text: "judge 2" }], tools: [] }, { preview: async () => {}, signal: new AbortController().signal });
  assert.equal(choiceBodies[1].reasoning_effort, "low");
  assert.equal("reasoning_effort" in choiceBodies[2], false);
  assert.equal("reasoning_effort" in choiceBodies[3], false);

  // "compact" defaults to auto reasoning_effort "low" unless overridden (or cleared via "provider-default").
  const compactBodies: any[] = [];
  const makeCompactP = (params?: Record<string, any>) =>
    models(
      { providers: { one: { url: "http://one.test/v1", key: "TEST_KEY" } }, text: { default: "one/m" }, ...(params ? { params } : {}) },
      {
        fetch: async (_u, init) => {
          compactBodies.push(JSON.parse(String(init?.body)));
          return new Response(chunk({ content: "Summary." }, "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
        },
      },
    );
  for (const p of [makeCompactP(), makeCompactP({ compact: { reasoningEffort: "medium" } }), makeCompactP({ compact: { reasoningEffort: "provider-default" } })]) {
    await p.provides.get("model@1")!.methods.text!({ purpose: "compact", preview: false, messages: [{ role: "user", text: "summarize" }], tools: [] }, { preview: async () => {}, signal: new AbortController().signal });
  }
  assert.equal(compactBodies[0].reasoning_effort, "low");
  assert.equal(compactBodies[1].reasoning_effort, "medium");
  assert.equal("reasoning_effort" in compactBodies[2], false);
});

test("supportsParallelText checks live config before fallback capability", async () => {
  const cfg = { providers: { one: { url: "http://one.test/v1", key: "TEST_KEY" } }, text: { default: "one/m" } };
  const serialFallback = definePlugin({ id: "test.serial-fallback", scope: "host" }).provide(model, {
    text: async () => ({ model: "fallback", text: "", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } }),
  });
  const parallelFallback = definePlugin({ id: "test.parallel-fallback", scope: "host" }).provide(model, {
    supportsParallelText: async () => true,
    text: async () => ({ model: "fallback", text: "", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } }),
  });
  const check = (p: ReturnType<typeof models>) => p.provides.get("model@1")!.methods.supportsParallelText!(null, {});

  let live: typeof cfg | undefined = cfg;
  const withSerial = models(() => (live ? { config: live } : {}), { fallback: serialFallback });
  assert.equal(await check(withSerial), true, "live config supports parallel text even with a non-parallel fallback");
  live = undefined;
  assert.equal(await check(withSerial), false, "unconfigured source with non-parallel fallback returns false");
  assert.equal(await check(models(() => ({}))), false, "unconfigured source with no fallback returns false");
  assert.equal(await check(models(() => ({}), { fallback: parallelFallback })), true, "unconfigured source delegates to parallel-capable fallback");
});

test("offline catalog, LiteLLM pruning, tiered/cacheWrite pricing, contextBudget, and multi-protocol caching/telemetry", async () => {
  // 1. Verified catalog provider inference (never guesses unknown relays, localhost, or plugin providers).
  assert.equal(inferCatalogProvider({ type: "anthropic" }), "anthropic");
  assert.equal(inferCatalogProvider({ type: "openai" }), "openai");
  assert.equal(inferCatalogProvider({ type: "google" }), "google");
  assert.equal(inferCatalogProvider({ type: "vercel" }), "vercel");
  assert.equal(inferCatalogProvider({ url: "https://api.deepseek.com/v1" }), "deepseek");
  assert.equal(inferCatalogProvider({ url: "https://dashscope.aliyuncs.com/compatible-mode/v1" }), "dashscope");
  assert.equal(inferCatalogProvider({ url: "https://openrouter.ai/api/v1" }), "openrouter");
  assert.equal(inferCatalogProvider({ url: "http://127.0.0.1:11434/v1" }), undefined);
  assert.equal(inferCatalogProvider({ url: "https://my-relay.example/v1" }), undefined);
  assert.equal(inferCatalogProvider({ type: "anthropic", url: "http://proxy.test/v1" }), undefined);
  assert.equal(inferCatalogProvider({ type: "plugin" }), undefined);

  // 2. Catalog lookup: exact, dated snapshot stripping, gateway vendor/model & dot-version Claude fallback.
  assert.equal(lookupCatalogModel("deepseek", "deepseek-chat")?.contextTokens, 128000);
  assert.equal(lookupCatalogModel("anthropic", "claude-sonnet-4-5-20250929")?.contextTokens, 1000000);
  assert.equal(lookupCatalogModel("openai", "gpt-4o-2024-11-20")?.contextTokens, 128000);
  assert.equal(lookupCatalogModel("openrouter", "anthropic/claude-sonnet-5.6")?.contextTokens, 1000000);
  assert.equal(lookupCatalogModel("vercel", "openai/gpt-6.3-astra")?.contextTokens, 1000000);
  assert.equal(lookupCatalogModel("openrouter", "qwen/qwen3-max")?.price?.tiers?.[0]?.aboveTokens, 256000);
  assert.equal(lookupCatalogModel("deepseek", "openai/gpt-4o"), undefined);

  // 3. pruneLitellmCatalog strips non-chat/regional clones, deduplicates dated snapshots, converts per-token costs & tiers.
  const pruned = pruneLitellmCatalog({
    sample_spec: { max_tokens: 4096 },
    "openai/gpt-4o": { litellm_provider: "openai", mode: "chat", max_input_tokens: 128000, max_output_tokens: 16384, input_cost_per_token: 0.0000025, output_cost_per_token: 0.00001, cache_read_input_token_cost: 0.00000125 },
    "openai/gpt-4o-2024-11-20": { litellm_provider: "openai", mode: "chat", max_input_tokens: 128000, max_output_tokens: 16384, input_cost_per_token: 0.0000025, output_cost_per_token: 0.00001 },
    "text-embedding-3-large": { litellm_provider: "openai", mode: "embedding", max_input_tokens: 8191, input_cost_per_token: 0.00000013, output_cost_per_token: 0 },
    "us.anthropic.claude-sonnet-4": { litellm_provider: "bedrock_converse", mode: "chat", max_input_tokens: 200000, input_cost_per_token: 0.000003, output_cost_per_token: 0.000015 },
    "claude-sonnet-4-5": {
      litellm_provider: "anthropic", mode: "chat", max_input_tokens: 1000000, max_output_tokens: 64000,
      input_cost_per_token: 0.000003, output_cost_per_token: 0.000015, cache_read_input_token_cost: 0.0000003, cache_creation_input_token_cost: 0.00000375,
      input_cost_per_token_above_200k_tokens: 0.000006, output_cost_per_token_above_200k_tokens: 0.0000225,
      cache_read_input_token_cost_above_200k_tokens: 0.0000006, cache_creation_input_token_cost_above_200k_tokens: 0.0000075,
    },
  });
  assert.deepEqual(Object.keys(pruned.providers), ["anthropic", "openai"]);
  assert.deepEqual(Object.keys(pruned.providers.openai!), ["gpt-4o"]);
  assert.deepEqual(pruned.providers.anthropic!["claude-sonnet-4-5"]?.price, {
    input: 3, output: 15, cached: 0.3, cacheWrite: 3.75,
    tiers: [{ aboveTokens: 200000, input: 6, output: 22.5, cached: 0.6, cacheWrite: 7.5 }],
  });

  // 4. Precedence, tiered cost, cacheWrite, and auto-compaction character budget.
  const cfg = {
    providers: {
      ant: { type: "anthropic" as const },
      ds: { url: "https://api.deepseek.com/v1" },
      local: { url: "http://127.0.0.1:11434/v1" },
    },
    text: { default: "ant/claude-sonnet-5-6", judge: "ds/deepseek-chat", localRole: "local/qwen3" },
    specs: { "ant/claude-sonnet-5-6": { compactCapTokens: 100_000 } },
  };
  assert.deepEqual(resolveModelSpec(cfg, "ant/claude-sonnet-5-6"), {
    contextTokens: 1000000, maxOutputTokens: 64000, compactCapTokens: 100_000, cacheMode: "anthropic", source: "manual",
  });
  assert.equal(resolveModelSpec(cfg, "local/qwen3"), undefined);
  assert.equal(resolveModelPrice(cfg, "local/qwen3"), undefined);
  assert.equal(estimateCost(cfg, "local/qwen3", { input: 1000, cached: 0, output: 500 }), undefined);

  // Under 200k tier: base Anthropic rate ($3 in, $0.3 cached, $3.75 write, $15 out).
  const baseAnt = estimateCost(cfg, "ant/claude-sonnet-5-6", { input: 100_000, cached: 20_000, cacheWrite: 30_000, output: 10_000 })!;
  assert.ok(Math.abs(baseAnt - ((50_000 * 3 + 20_000 * 0.3 + 30_000 * 3.75 + 10_000 * 15) / 1_000_000)) < 1e-12);
  // Above 200k tier: long-context rate ($6 in, $0.6 cached, $7.5 write, $22.5 out).
  const highAnt = estimateCost(cfg, "ant/claude-sonnet-5-6", { input: 250_000, cached: 100_000, cacheWrite: 50_000, output: 10_000 })!;
  assert.ok(Math.abs(highAnt - ((100_000 * 6 + 100_000 * 0.6 + 50_000 * 7.5 + 10_000 * 22.5) / 1_000_000)) < 1e-12);

  // computeAutoCompactAtChars: manual compactCapTokens=100k -> 300k chars (en) / 150k chars (zh); unknown local -> null.
  assert.equal(computeAutoCompactAtChars(cfg, "narrate", "en"), 300_000);
  assert.equal(computeAutoCompactAtChars(cfg, "narrate", "zh-CN"), 150_000);
  assert.equal(computeAutoCompactAtChars(cfg, "localRole", "en"), null);

  // model@1/contextBudget delegates to fallback when unconfigured and computes budget when configured.
  const budgetFallback = definePlugin({ id: "test.budget-fb", scope: "host" }).provide(model, {
    contextBudget: async () => ({ compactAtChars: 42_000 }),
    text: async () => ({ model: "fb", text: "", toolCalls: [], usage: { input: 0, cached: 0, output: 0 } }),
  });
  const liveModels = models(cfg);
  assert.deepEqual(await liveModels.provides.get("model@1")!.methods.contextBudget!({ purpose: "narrate" }, { language: "en" }), { compactAtChars: 300_000 });
  assert.equal(await liveModels.provides.get("model@1")!.methods.contextBudget!({ purpose: "localRole" }, { language: "en" }), null);
  const fbModels = models(() => ({}), { fallback: budgetFallback });
  assert.deepEqual(await fbModels.provides.get("model@1")!.methods.contextBudget!({ purpose: "narrate" }, { language: "en" }), { compactAtChars: 42_000 });

  // 5. Anthropic prompt caching enabled by default and disabled when specs.cacheMode === "none", plus cacheWrite extraction.
  const antBodies: any[] = [];
  const antCacheSse =
    anthropicEvent("message_start", { type: "message_start", message: { id: "m1", model: "claude-sonnet-5-6", role: "assistant", usage: { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 60 }, content: [] } }) +
    anthropicEvent("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
    anthropicEvent("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } }) +
    anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }) +
    anthropicEvent("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }) +
    anthropicEvent("message_stop", { type: "message_stop" });
  const antCacheP = models(
    {
      providers: { a: { type: "anthropic", key: "TEST_KEY" } },
      text: { default: "a/claude-sonnet-5-6", uncached: "a/claude-haiku-5-5" },
      specs: { "a/claude-haiku-5-5": { cacheMode: "none" } },
    },
    { fetch: async (_u, i) => { antBodies.push(JSON.parse(String(i?.body))); return new Response(antCacheSse, { status: 200, headers: { "content-type": "text/event-stream" } }); } },
  );
  const antCall = (purpose: string) => antCacheP.provides.get("model@1")!.methods.text!({ purpose, preview: false, messages: [{ role: "system", text: "Rules." }, { role: "user", text: "Go." }], tools: [] }, { preview: async () => {}, signal: new AbortController().signal }) as Promise<any>;
  const rCached = await antCall("narrate");
  await antCall("uncached");
  assert.deepEqual(antBodies[0].cache_control, { type: "ephemeral" });
  assert.equal("cache_control" in antBodies[1], false);
  assert.deepEqual(rCached.usage, { input: 200, cached: 40, cacheWrite: 60, output: 5, cacheReported: true });

  // 6. Multi-protocol OpenAI-compatible cache telemetry: DeepSeek prompt_cache_hit_tokens, prompt_tokens_details, and unreported relay.
  const usagePayloads = [
    { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200 },
    { prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 300 } },
    { prompt_tokens: 400, completion_tokens: 10 },
  ];
  let idx = 0;
  const dsP = models(
    { providers: { d: { url: "https://api.deepseek.com/v1", key: "TEST_KEY" } }, text: { default: "d/deepseek-chat" } },
    {
      fetch: async () => {
        const u = usagePayloads[idx++]!;
        const body = chunk({ content: "ok" }) + `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "deepseek-chat", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: u })}\n\ndata: [DONE]\n\n`;
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  );
  const dsAsk = () => dsP.provides.get("model@1")!.methods.text!({ purpose: "narrate", preview: false, messages: [{ role: "user", text: "hi" }], tools: [] }, { preview: async () => {}, signal: new AbortController().signal }) as Promise<any>;
  assert.deepEqual((await dsAsk()).usage, { input: 1000, cached: 800, output: 50, cacheReported: true });
  assert.deepEqual((await dsAsk()).usage, { input: 500, cached: 300, output: 20, cacheReported: true });
  assert.deepEqual((await dsAsk()).usage, { input: 400, cached: 0, output: 10, cacheReported: false });

  // 7. Wire-protocol cacheMode normalization: OpenRouter Claude fallback normalizes "anthropic" -> "implicit" on openai-compatible wire.
  assert.equal(effectiveCacheMode("openai-compatible", "anthropic"), "implicit");
  assert.equal(effectiveCacheMode("anthropic", "auto"), "anthropic");
  assert.equal(effectiveCacheMode("anthropic", "none"), "none");
  const orTest = await testConnection({
    provider: "or",
    type: "openai-compatible",
    url: "https://openrouter.ai/api/v1",
    model: "anthropic/claude-sonnet-4.5",
    apiKey: "sk-test",
    fetch: async () => new Response(JSON.stringify({ id: "1", object: "chat.completion", created: 0, model: "anthropic/claude-sonnet-4.5", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } } }), { status: 200, headers: { "content-type": "application/json" } }),
  });
  assert.equal(orTest.ok, true);
  if (orTest.ok) assert.equal(orTest.diagnostics?.cacheMode, "implicit");
});
