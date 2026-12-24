import assert from "node:assert/strict";
import { test } from "node:test";
import { models } from "../plugins/models/index.ts";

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
  await assert.rejects(refused([{ role: "user", text: "hi" }]), /wrong key \*\*\*/);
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
