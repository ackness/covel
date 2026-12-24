import assert from "node:assert/strict";
import { test } from "node:test";
import { shortId } from "#kernel";
import { modelVercel } from "../plugins/model-vercel/index.ts";

const chunk = (delta: object, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

function setup(body: string, status = 200) {
  const requests: any[] = [];
  const plugin = modelVercel({
    baseURL: "http://model.test/v1",
    model: "m",
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
    },
  });
  const previews: string[] = [];
  const text = plugin.provides.get("model@1")!.methods.text!;
  const ask = (messages: unknown[]) =>
    text(
      { purpose: "test", preview: true, messages, tools: [{ name: "combat@1/start", description: "d", input: { type: "object" } }] },
      { id: shortId, preview: async (part: string) => void previews.push(part) },
    ) as Promise<any>;
  return { ask, requests, previews };
}

test("tool names and provider data survive the round trip", async () => {
  const { ask, requests, previews } = setup(
    chunk({ role: "assistant", reasoning_content: "hmm" }) +
      chunk({ content: "Look " }) +
      chunk({ content: "out!" }) +
      chunk({ tool_calls: [{ index: 0, id: "call_00_ZkP9vWq3TtB7xLmN2cRy8", type: "function", function: { name: "combat_1_start", arguments: '{"hp":3}' } }] }) +
      chunk({}, "tool_calls") +
      "data: [DONE]\n\n",
  );
  const user = { role: "user", text: "hi" };
  const { message } = await ask([{ role: "system", text: "rules" }, user]);
  assert.deepEqual(previews, ["Look ", "out!"]);
  assert.equal(message.text, "Look out!");
  const { id } = message.toolCalls[0];
  assert.match(id, /^call-[a-z0-9]{4}$/);
  assert.deepEqual(message.toolCalls, [{ id, name: "combat@1/start", input: { hp: 3 } }]);

  await ask([
    { role: "system", text: "rules" },
    user,
    JSON.parse(JSON.stringify(message)),
    { role: "tool", id, name: "combat@1/start", result: { started: true } },
  ]);
  const [first, second] = requests;
  assert.deepEqual(second.messages.slice(0, 2), first.messages);
  assert.equal(second.messages[2].reasoning_content, "hmm");
  assert.equal(second.messages[2].tool_calls[0].function.name, "combat_1_start");
  assert.equal(second.messages[2].tool_calls[0].id, id);
  assert.equal(second.messages[3].tool_call_id, id);
});

test("a call to an unknown tool gets one answer, not two", async () => {
  const { ask, requests } = setup(
    chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "nope", arguments: "{bad" } }] }) +
      chunk({}, "tool_calls") +
      "data: [DONE]\n\n",
  );
  const { message } = await ask([{ role: "user", text: "hi" }]);
  assert.equal(message.toolCalls.length, 1);
  await ask([{ role: "user", text: "hi" }, message, { role: "tool", id: message.toolCalls[0].id, name: "nope", result: { error: "no such tool" } }]);
  assert.equal(requests[1].messages.filter((m: { role: string }) => m.role === "tool").length, 1);
});

test("a provider error is reported, not swallowed", async () => {
  const { ask } = setup(JSON.stringify({ error: { message: "bad key" } }), 401);
  await assert.rejects(ask([{ role: "user", text: "hi" }]), /The model failed/);
});
