import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKernel } from "#kernel";
import { debugJsonl } from "../plugins/debug-jsonl/index.ts";
import { defaultProviderUrls, estimateCost, models, modelsSchema, resolvePrice, testConnection, withReasoningSink } from "../plugins/models/index.ts";
import narrator from "../plugins/narrator/index.ts";
import { storageMemory } from "../plugins/storage-memory/index.ts";
import { readTexts } from "../cli/texts.ts";

const chunk = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

process.env.TEST_KEY = "sk-test";

function setup(body: string | ((signal: AbortSignal) => Response | Promise<Response>), status = 200) {
  const requests: any[] = [];
  const plugin = models(
    {
      providers: { one: { url: "http://one.test/v1", key: "TEST_KEY" }, two: { url: "http://two.test/v1" } },
      text: { default: "one/maker/large", judge: "two/small" },
    },
    {
      timeout: typeof body === "string" ? 50 : 10_000,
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
  const ask = (messages: unknown[], purpose = "test", signal = new AbortController().signal) =>
    text(
      { purpose, preview: true, messages, tools: [{ name: "combat@1/start", description: "d", input: { type: "object" } }] },
      { preview: async (part: string) => void previews.push(part), signal },
    ) as Promise<any>;
  return { ask, requests, previews };
}

test("text streams, and tool names survive the round trip", async () => {
  const { ask, requests, previews } = setup(
    chunk({ role: "assistant", reasoning_content: "hmm" }) +
      chunk({ content: "Look " }) +
      chunk({ content: "out!" }) +
      chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "combat_1_start", arguments: '{"hp":3}' } }] }) +
      chunk({}, "tool_calls") +
      "data: [DONE]\n\n",
  );
  const { text, toolCalls } = await ask([{ role: "system", text: "rules" }, { role: "user", text: "hi" }]);
  assert.deepEqual(previews, ["Look ", "out!"]);
  assert.equal(text, "Look out!");
  assert.deepEqual(toolCalls, [{ name: "combat@1/start", input: { hp: 3 } }]);
  assert.deepEqual(requests[0].messages, [{ role: "system", content: "rules" }, { role: "user", content: "hi" }]);
  assert.equal(requests[0].tools[0].function.name, "combat_1_start");
});

test("a provider error is reported, not swallowed", async () => {
  const { ask } = setup(JSON.stringify({ error: { message: "bad key" } }), 401);
  await assert.rejects(ask([{ role: "user", text: "hi" }]), /one\/maker\/large failed/);
});

test("half an answer is none, and a key is never repeated", async () => {
  const { ask } = setup(chunk({ content: "They reach for the" }, "length") + "data: [DONE]\n\n");
  await assert.rejects(ask([{ role: "user", text: "hi" }]), /stopped in the middle/);
  const { ask: refused } = setup(JSON.stringify({ error: { message: `wrong key sk-test` } }), 401);
  await assert.rejects(
    refused([{ role: "user", text: "hi" }]),
    (err: { message?: string; retryable?: boolean }) =>
      /one\/maker\/large failed: authentication failed \(HTTP 401\)/.test(err.message ?? "") &&
      !(err.message ?? "").includes("sk-test") &&
      !(err.message ?? "").includes("wrong key") &&
      err.retryable === false,
  );
});

test("upstream errors never forward 4-char key fragments to callers or raw debug JSONL while normal prose stays intact", async (t) => {
  const key = "lantern-secret-9876";
  const envName = "COVEL_TEST_FRAGMENT_KEY";
  process.env[envName] = key;
  t.after(() => { delete process.env[envName]; });

  // 1. testConnection on 401 echoing only the last 4 chars of the key leaves zero fragment.
  const conn = await testConnection({
    provider: "one",
    model: "m",
    url: "http://one.test/v1",
    apiKey: key,
    fetch: async () => new Response(JSON.stringify({ error: { message: "Incorrect API key provided: ...9876" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    }),
  });
  assert.equal(conn.ok, false);
  if (!conn.ok) {
    assert.equal(conn.error, "authentication failed (HTTP 401)");
    assert.doesNotMatch(conn.error, /9876|lantern|Incorrect API key/i);
  }

  // 2. Full kernel turn with raw --debug JSONL: mock 401 echoing last 4 chars leaves zero fragment in error or JSONL.
  const dir = mkdtempSync(join(tmpdir(), "covel-debug-401-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tracePath = join(dir, "trace.jsonl");
  const kernel = createKernel({
    texts: { "official.narrator": readTexts(join(import.meta.dirname, "../plugins/narrator/texts")) },
    plugins: [
      storageMemory(),
      debugJsonl(tracePath),
      models(
        { providers: { one: { url: "http://one.test/v1", key: envName } }, text: { default: "one/m" } },
        {
          fetch: async () => new Response(JSON.stringify({ error: { message: "Invalid key ending in 9876" } }), {
            status: 401,
            headers: { "content-type": "application/json" },
          }),
        },
      ),
      narrator,
    ],
  });
  const game = await kernel.create({
    id: "frag-test",
    main: "official.narrator",
    plugins: ["official.narrator"],
    language: "en",
    settings: { "official.narrator": { world: "Harbour." } },
    origin: { world: "test" },
  });
  const turn = await game.call("main@1/respond", { text: "Look around." });
  assert.equal(turn.ok, false);
  if (!turn.ok) {
    assert.equal(turn.error.code, "unavailable");
    assert.equal(turn.error.retryable, false);
    assert.match(turn.error.message, /HTTP 401/);
    assert.doesNotMatch(turn.error.message, /9876|Invalid key/i);
  }
  const rawTrace = readFileSync(tracePath, "utf8");
  assert.ok(rawTrace.includes("HTTP 401"), `expected mapped HTTP 401 in trace: ${rawTrace}`);
  assert.doesNotMatch(rawTrace, /9876|Invalid key|lantern-secret/);

  // 3. Status/category mapping, network/timeout handling, and SSE stream errors never forward raw upstream bodies while preserving retryable semantics.
  for (const [status, headers, expected] of [
    [403, {}, "access forbidden (HTTP 403)"],
    [429, {}, "rate limited (HTTP 429)"],
    [503, {}, "upstream server error (HTTP 503)"],
    [503, { "cf-mitigated": "challenge" }, "blocked by challenge (HTTP 503)"],
  ] as const) {
    const res = await testConnection({
      provider: "one",
      model: "m",
      url: "http://one.test/v1",
      apiKey: key,
      fetch: async () => new Response(JSON.stringify({ error: { message: `secret tail 9876 status ${status}` } }), {
        status,
        headers: { "content-type": "application/json", ...headers },
      }),
    });
    assert.deepEqual(res, { ok: false, error: expected });
  }
  assert.deepEqual(
    await testConnection({
      provider: "one",
      model: "m",
      url: "http://one.test/v1",
      apiKey: key,
      fetch: async () => { throw new TypeError("fetch failed"); },
    }),
    { ok: false, error: "network error" },
  );
  assert.deepEqual(
    await testConnection({
      provider: "one",
      model: "m",
      url: "http://one.test/v1",
      apiKey: key,
      timeout: 25,
      fetch: async (_u, init) => new Promise((_, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal!.reason), { once: true })),
    }),
    { ok: false, error: "request timed out" },
  );

  // Verify models().text preserves retryable=false on 403/429/503-challenge and never leaks 9876.
  for (const [status, headers, pattern] of [
    [403, {}, /access forbidden \(HTTP 403\)/],
    [429, {}, /rate limited \(HTTP 429\)/],
    [503, { "cf-mitigated": "challenge" }, /blocked by challenge \(HTTP 503\)/],
  ] as const) {
    const p = models(
      { providers: { one: { url: "http://one.test/v1", key: envName } }, text: { default: "one/m" } },
      {
        fetch: async () => new Response(JSON.stringify({ error: { message: `secret tail 9876 status ${status}` } }), {
          status,
          headers: { "content-type": "application/json", ...headers },
        }),
      },
    );
    await assert.rejects(
      p.provides.get("model@1")!.methods.text!(
        { purpose: "narrate", preview: false, messages: [{ role: "user", text: "hi" }], tools: [] },
        { preview: async () => {}, signal: new AbortController().signal },
      ),
      (err: { message?: string; retryable?: boolean }) =>
        pattern.test(err.message ?? "") && !(err.message ?? "").includes("9876") && err.retryable === false,
    );
  }

  // SSE mid-stream provider error echoing 9876 never leaks raw upstream message.
  const sseErrPlugin = models(
    { providers: { one: { url: "http://one.test/v1", key: envName } }, text: { default: "one/m" } },
    {
      fetch: async () => new Response(`data: ${JSON.stringify({ error: { message: "stream rejected ...9876" } })}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    },
  );
  await assert.rejects(
    sseErrPlugin.provides.get("model@1")!.methods.text!(
      { purpose: "narrate", preview: true, messages: [{ role: "user", text: "hi" }], tools: [] },
      { preview: async () => {}, signal: new AbortController().signal },
    ),
    (err: { message?: string; retryable?: boolean }) =>
      /provider stream error/.test(err.message ?? "") && !(err.message ?? "").includes("9876") && err.retryable === false,
  );

  // 4. Normal story prose containing the key's 6-char prefix ("lanter" / "lantern") and 4-char suffix ("9876") stays intact,
  // while the full key (split across chunks or in tool args) is still scrubbed.
  const prosePlugin = models(
    { providers: { one: { url: "http://one.test/v1", key: envName } }, text: { default: "one/m" } },
    {
      fetch: async () => new Response(
        chunk({ role: "assistant", content: "The lanter" }) +
          chunk({ content: "n glows at pier 9876; full lanter" }) +
          chunk({ content: "n-secret-9876 stays hidden." }) +
          chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "log_note", arguments: JSON.stringify({ note: "lantern 9876 and lantern-secret-9876" }) } }] }) +
          chunk({}, "tool_calls") +
          "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    },
  );
  const previews: string[] = [];
  const res = (await prosePlugin.provides.get("model@1")!.methods.text!(
    {
      purpose: "narrate",
      preview: true,
      messages: [{ role: "user", text: "hi" }],
      tools: [{ name: "log_note", description: "d", input: { type: "object", properties: { note: { type: "string" } } } }],
    },
    { preview: async (p: string) => void previews.push(p), signal: new AbortController().signal },
  )) as { text: string; toolCalls: { input: { note: string } }[] };
  assert.equal(previews.join(""), "The lantern glows at pier 9876; full *** stays hidden.");
  assert.equal(res.text, "The lantern glows at pier 9876; full *** stays hidden.");
  assert.equal(res.toolCalls[0]?.input.note, "lantern 9876 and ***");
});

test("each purpose gets its own model", async () => {
  const { ask, requests } = setup(chunk({ content: "yes" }, "stop") + "data: [DONE]\n\n");
  assert.equal((await ask([{ role: "user", text: "hi" }], "judge")).model, "two/small");
  assert.equal((await ask([{ role: "user", text: "hi" }])).model, "one/maker/large");
  assert.deepEqual(requests.map((r) => [r.url, r.model]), [
    ["http://two.test/v1/chat/completions", "small"],
    ["http://one.test/v1/chat/completions", "maker/large"],
  ]);
});

test("generation parameters merge default with per-task overrides and omit provider-default reasoning", async () => {
  const requests: any[] = [];
  const plugin = models(
    {
      providers: { one: { url: "http://one.test/v1", key: "TEST_KEY" }, two: { url: "http://two.test/v1" } },
      text: { default: "one/base", judge: "two/fast", combat: "two/tactician" },
      params: {
        default: {
          reasoningEffort: "medium",
          maxOutputTokens: 2048,
          temperature: 0.8,
          topP: 0.95,
          presencePenalty: 0.2,
          frequencyPenalty: 0.1,
          seed: 42,
          stopSequences: ["END"],
        },
        judge: { reasoningEffort: "none", temperature: 0.1, maxOutputTokens: 512 },
        combat: { reasoningEffort: "provider-default", temperature: 0.3 },
      },
    },
    {
      fetch: async (url, init) => {
        requests.push({ url, ...JSON.parse(String(init?.body)) });
        return new Response(chunk({ content: "ok" }, "stop") + "data: [DONE]\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      },
    },
  );
  const text = plugin.provides.get("model@1")!.methods.text!;
  const ask = (purpose: string) =>
    text({ purpose, preview: false, messages: [{ role: "user", text: "hi" }], tools: [] }, { preview: async () => {}, signal: new AbortController().signal });

  await ask("narrate");
  await ask("judge");
  await ask("combat");

  assert.equal(requests[0].model, "base");
  assert.equal(requests[0].reasoning_effort, "medium");
  assert.equal(requests[0].max_tokens, 2048);
  assert.equal(requests[0].temperature, 0.8);
  assert.equal(requests[0].top_p, 0.95);
  assert.equal(requests[0].presence_penalty, 0.2);
  assert.equal(requests[0].frequency_penalty, 0.1);
  assert.equal(requests[0].seed, 42);
  assert.deepEqual(requests[0].stop, ["END"]);

  assert.equal(requests[1].model, "fast");
  assert.equal(requests[1].reasoning_effort, "none");
  assert.equal(requests[1].max_tokens, 512);
  assert.equal(requests[1].temperature, 0.1);
  assert.equal(requests[1].seed, 42);

  assert.equal(requests[2].model, "tactician");
  assert.equal("reasoning_effort" in requests[2], false);
  assert.equal(requests[2].temperature, 0.3);
  assert.equal(requests[2].max_tokens, 2048);
});

test("prices match full provider/model or bare model name and estimate cost without double-counting cache", () => {
  const config = {
    prices: {
      "one/maker/large": { input: 2, cached: 0.5, output: 8 },
      small: { input: 0.4, output: 1.2 },
    },
  };
  assert.deepEqual(resolvePrice(config, "one/maker/large"), { input: 2, cached: 0.5, output: 8 });
  assert.deepEqual(resolvePrice(config, "two/small"), { input: 0.4, output: 1.2 });
  assert.equal(resolvePrice(config, "two/unknown"), undefined);
  assert.equal(estimateCost(config, "two/unknown", { input: 1000, cached: 0, output: 500 }), undefined);
  // 1M total input with 400k cached => 600k uncached ($1.20) + 400k cached ($0.20) + 500k output ($4.00) = $5.40
  const cost = estimateCost(config, "one/maker/large", { input: 1_000_000, cached: 400_000, output: 500_000 });
  assert.ok(cost !== undefined && Math.abs(cost - 5.4) < 1e-9, `unexpected cost ${cost}`);
  // Without explicit cached rate, cached tokens price at input rate
  const bareCost = estimateCost(config, "two/small", { input: 1_000_000, cached: 500_000, output: 1_000_000 });
  assert.ok(bareCost !== undefined && Math.abs(bareCost - 1.6) < 1e-9, `unexpected bareCost ${bareCost}`);
});

test("a wrong choice of models stops the program at once", () => {
  const providers = { one: { url: "http://one.test/v1", key: "COVEL_NO_SUCH_KEY" } };
  assert.throws(() => models({ providers, text: { default: "one/m" } }), /COVEL_NO_SUCH_KEY/);
  assert.throws(() => models({ providers: {}, text: { default: "one/m" } }), /known provider/);
});

test("a provider that says nothing is given up", async () => {
  const { ask } = setup("silence");
  await assert.rejects(ask([{ role: "user", text: "hi" }]), /failed/);
});

test("network and temporary HTTP failures get two retries before any output", async () => {
  let tries = 0;
  const { ask, requests, previews } = setup(() => {
    if (++tries === 1) throw new TypeError("fetch failed");
    if (tries === 2) return new Response("busy", { status: 408 });
    return new Response(chunk({ content: "Yes." }, "stop") + "data: [DONE]\n\n");
  });
  assert.equal((await ask([{ role: "user", text: "hi" }])).text, "Yes.");
  assert.equal(requests.length, 3);
  assert.deepEqual(previews, ["Yes."]);
});

test("refusals are final and cancellation ends the retry wait", async () => {
  const messages = [{ role: "user", text: "hi" }];
  for (const status of [401, 402, 403, 429, 503]) {
    const { ask, requests } = setup(() => new Response("refused", { status, headers: status === 503 ? { "cf-mitigated": "challenge" } : {} }));
    await assert.rejects(ask(messages), { retryable: false });
    assert.equal(requests.length, 1);
  }
  const controller = new AbortController();
  const { ask, requests } = setup(() => new Response("busy", { status: 503 }));
  const timer = setTimeout(() => controller.abort(), 50);
  await assert.rejects(ask(messages, "test", controller.signal));
  clearTimeout(timer);
  assert.deepEqual([controller.signal.aborted, requests.length], [true, 1]);
});

test("a network failure after output is final", async () => {
  const { ask, requests, previews } = setup(() => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode(chunk({ content: "First." })));
      setTimeout(() => stream.error(new TypeError("terminated")), 50);
    },
  })));
  await assert.rejects(ask([{ role: "user", text: "hi" }]), { retryable: false });
  assert.deepEqual(previews, ["First."]);
  assert.equal(requests.length, 1);
});

const anthropicEvent = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

test("anthropic provider routes to native Messages API, streams text/tools/cache, and scrubs keys", async (t) => {
  const key = "ant-secret-1234567890";
  process.env.TEST_ANT_KEY = key;
  process.env.ANTHROPIC_API_KEY = "ambient-anthropic-must-not-leak";
  process.env.ANTHROPIC_BASE_URL = "https://ambient.invalid/v1";
  t.after(() => {
    delete process.env.TEST_ANT_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_BASE_URL;
  });

  const seen: { url: string; headers: Headers; body: any }[] = [];
  const sse =
    anthropicEvent("message_start", {
      type: "message_start",
      message: { id: "msg_1", model: "claude-sonnet-4-5", role: "assistant", usage: { input_tokens: 100, cache_read_input_tokens: 40 }, content: [] },
    }) +
    anthropicEvent("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
    anthropicEvent("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } }) +
    anthropicEvent("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world!" } }) +
    anthropicEvent("content_block_stop", { type: "content_block_stop", index: 0 }) +
    anthropicEvent("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "combat_1_start", input: {} } }) +
    anthropicEvent("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"hp":5}' } }) +
    anthropicEvent("content_block_stop", { type: "content_block_stop", index: 1 }) +
    anthropicEvent("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } }) +
    anthropicEvent("message_stop", { type: "message_stop" });

  const plugin = models(
    {
      providers: {
        claude: { type: "anthropic", key: "TEST_ANT_KEY" },
        noKey: { type: "anthropic", url: "http://proxy.test/v1" },
      },
      text: { default: "claude/claude-sonnet-4-5", judge: "noKey/claude-haiku-4-5" },
      params: { default: { maxOutputTokens: 256, temperature: 0.6 } },
    },
    {
      fetch: async (url, init) => {
        seen.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  );
  const text = plugin.provides.get("model@1")!.methods.text!;
  const previews: string[] = [];
  const res = (await text(
    {
      purpose: "narrate",
      preview: true,
      messages: [{ role: "system", text: "Be brief." }, { role: "user", text: "Hi" }],
      tools: [{ name: "combat@1/start", description: "Start fight", input: { type: "object", properties: { hp: { type: "integer" } } } }],
    },
    { preview: async (p: string) => void previews.push(p), signal: new AbortController().signal },
  )) as any;

  assert.equal(seen[0]!.url, `${defaultProviderUrls.anthropic}/messages`);
  assert.equal(seen[0]!.headers.get("x-api-key"), key);
  assert.equal(seen[0]!.body.model, "claude-sonnet-4-5");
  assert.equal(seen[0]!.body.max_tokens, 256);
  assert.equal(seen[0]!.body.temperature, 0.6);
  assert.deepEqual(previews, ["Hello ", "world!"]);
  assert.equal(res.text, "Hello world!");
  assert.deepEqual(res.toolCalls, [{ name: "combat@1/start", input: { hp: 5 } }]);
  assert.equal(res.usage.cached, 40);
  assert.equal(res.usage.output, 12);

  // Provider with no key never falls back to ambient ANTHROPIC_API_KEY.
  await text(
    { purpose: "judge", preview: false, messages: [{ role: "user", text: "Hi" }], tools: [] },
    { preview: async () => {}, signal: new AbortController().signal },
  );
  assert.equal(seen[1]!.url, "http://proxy.test/v1/messages");
  assert.equal(seen[1]!.headers.get("x-api-key"), "");

  // testConnection uses Anthropic SDK path and scrubs apiKey on error.
  let testedUrl = "";
  const conn = await testConnection({
    provider: "claude",
    type: "anthropic",
    model: "claude-sonnet-4-5",
    apiKey: key,
    fetch: async (url) => {
      testedUrl = String(url);
      return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: `bad ${key}` } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(testedUrl, `${defaultProviderUrls.anthropic}/messages`);
  assert.equal(conn.ok, false);
  if (!conn.ok) assert.doesNotMatch(conn.error, /ant-se|567890/);
});

test("google provider routes to native Gemini API, streams text/tools/cache, and isolates ambient keys", async (t) => {
  const key = "goog-secret-9876543210";
  process.env.TEST_GOOG_KEY = key;
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "ambient-google-must-not-leak";
  t.after(() => {
    delete process.env.TEST_GOOG_KEY;
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  });

  const seen: { url: string; headers: Headers; body: any }[] = [];
  const sse =
    `data: ${JSON.stringify({
      candidates: [{ content: { role: "model", parts: [{ text: "Storm " }] } }],
    })}\n\n` +
    `data: ${JSON.stringify({
      candidates: [{
        content: {
          role: "model",
          parts: [
            { text: "ahead." },
            { functionCall: { name: "combat_1_start", args: { hp: 7 } } },
          ],
        },
        finishReason: "STOP",
      }],
      usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 50, candidatesTokenCount: 15 },
    })}\n\n`;

  const plugin = models(
    {
      providers: {
        gem: { type: "google", key: "TEST_GOOG_KEY" },
        custom: { type: "google", url: "http://gem-proxy.test/v1beta" },
      },
      text: { default: "gem/gemini-2.5-flash", judge: "custom/gemini-2.5-flash" },
      params: { default: { maxOutputTokens: 512, temperature: 0.4, topK: 32 } },
    },
    {
      fetch: async (url, init) => {
        seen.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    },
  );
  const text = plugin.provides.get("model@1")!.methods.text!;
  const previews: string[] = [];
  const res = (await text(
    {
      purpose: "narrate",
      preview: true,
      messages: [{ role: "system", text: "Narrate." }, { role: "user", text: "Go" }],
      tools: [{ name: "combat@1/start", description: "Start fight", input: { type: "object", properties: { hp: { type: "integer" } } } }],
    },
    { preview: async (p: string) => void previews.push(p), signal: new AbortController().signal },
  )) as any;

  assert.equal(seen[0]!.url, `${defaultProviderUrls.google}/models/gemini-2.5-flash:streamGenerateContent?alt=sse`);
  assert.equal(seen[0]!.headers.get("x-goog-api-key"), key);
  assert.equal(seen[0]!.body.generationConfig.maxOutputTokens, 512);
  assert.equal(seen[0]!.body.generationConfig.temperature, 0.4);
  assert.equal(seen[0]!.body.generationConfig.topK, 32);
  assert.deepEqual(previews, ["Storm ", "ahead."]);
  assert.equal(res.text, "Storm ahead.");
  assert.deepEqual(res.toolCalls, [{ name: "combat@1/start", input: { hp: 7 } }]);
  assert.equal(res.usage.cached, 50);
  assert.equal(res.usage.output, 15);

  // Provider with no key never falls back to ambient GOOGLE_GENERATIVE_AI_API_KEY.
  await text(
    { purpose: "judge", preview: false, messages: [{ role: "user", text: "Go" }], tools: [] },
    { preview: async () => {}, signal: new AbortController().signal },
  );
  assert.equal(seen[1]!.url, "http://gem-proxy.test/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
  assert.equal(seen[1]!.headers.get("x-goog-api-key"), "");

  // testConnection succeeds via native Google generateContent endpoint.
  let testedUrl = "";
  const ok = await testConnection({
    provider: "gem",
    type: "google",
    model: "gemini-2.5-flash",
    apiKey: key,
    fetch: async (url) => {
      testedUrl = String(url);
      return new Response(
        JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.equal(testedUrl, `${defaultProviderUrls.google}/models/gemini-2.5-flash:generateContent`);
  assert.deepEqual(ok, { ok: true });

  // Schema validation: openai-compatible still requires url; anthropic and google allow omitting url.
  assert.equal(modelsSchema.safeParse({ providers: { o: { type: "openai-compatible" } }, text: { default: "o/m" } }).success, false);
  assert.equal(modelsSchema.safeParse({ providers: { a: { type: "anthropic" }, g: { type: "google" } }, text: { default: "a/m" } }).success, true);
});

test("reasoning-delta streams via sink/onReasoning only when preview=true, scrubs keys, caps at 16KB, and never pollutes text", async (t) => {
  const key = "reason-secret-key-554433";
  process.env.COVEL_TEST_REASON_KEY = key;
  t.after(() => { delete process.env.COVEL_TEST_REASON_KEY; });

  const streamedHook: string[] = [];
  const streamedSink: string[] = [];
  const plugin = models(
    { providers: { one: { url: "http://one.test/v1", key: "COVEL_TEST_REASON_KEY" } }, text: { default: "one/m" } },
    {
      onReasoning: (part) => streamedHook.push(part),
      fetch: async () => new Response(
        chunk({ role: "assistant", reasoning_content: "Plan: check reason-sec" }) +
          chunk({ reasoning_content: "ret-key-554433 then act. " }) +
          chunk({ reasoning_content: "x".repeat(20_000) }) +
          chunk({ content: "The door opens." }, "stop") +
          "data: [DONE]\n\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    },
  );
  const textFn = plugin.provides.get("model@1")!.methods.text!;
  const previews: string[] = [];
  const res = (await withReasoningSink(
    (part) => streamedSink.push(part),
    () => textFn(
      { purpose: "narrate", preview: true, messages: [{ role: "user", text: "Open it" }], tools: [] },
      { preview: async (p: string) => void previews.push(p), signal: new AbortController().signal },
    ),
  )) as { text: string; reasoning?: string };

  assert.equal(res.text, "The door opens.");
  assert.deepEqual(previews, ["The door opens."]);
  assert.ok(res.reasoning && res.reasoning.length === 16_384, `expected 16384 cap, got ${res.reasoning?.length}`);
  assert.ok(res.reasoning.startsWith("Plan: check *** then act. "));
  assert.equal(res.reasoning.includes(key), false);
  assert.equal(streamedSink.join(""), res.reasoning);
  assert.equal(streamedHook.join(""), res.reasoning);

  // When preview=false (e.g. judge), reasoning is captured on output but NEVER streamed to sink/onReasoning.
  streamedHook.length = 0;
  streamedSink.length = 0;
  const silent = (await withReasoningSink(
    (part) => streamedSink.push(part),
    () => textFn(
      { purpose: "judge", preview: false, messages: [{ role: "user", text: "Judge" }], tools: [] },
      { preview: async () => {}, signal: new AbortController().signal },
    ),
  )) as { text: string; reasoning?: string };
  assert.equal(silent.text, "The door opens.");
  assert.ok(silent.reasoning && silent.reasoning.length === 16_384);
  assert.deepEqual(streamedSink, []);
  assert.deepEqual(streamedHook, []);
});
