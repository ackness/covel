import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import timers from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AiProviderError,
  type GatewayOptions,
  type StreamEvent,
  type TextGenerationResult,
} from "@covel/ai-provider";
import type { ModelRequest } from "@covel/core";
import {
  decisionModelFromGateway,
  inspectJudgeSlot,
  inspectSlot,
  judgeFromSlot,
  ModelError,
  modelFromGateway,
  modelFromSlot,
  type EvaluationGateway,
  type TextGateway,
  type TextGatewayInput,
} from "../src/model.js";

const realSleep = timers.setTimeout;
/** Backoff waits end at once; the tests read how long each was meant to be. */
let waits: number[] = [];
let onWait: (() => void) | undefined;

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "covel-model-"));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  waits = [];
  onWait = undefined;
  vi.spyOn(timers, "setTimeout").mockImplementation((ms, value, options) => {
    waits.push(ms ?? 0);
    const wait = realSleep(0, value, options);
    onWait?.();
    return wait;
  });
  // Fail closed so no test can ever reach a real provider.
  vi.stubGlobal("fetch", () => {
    throw new Error("unexpected real network fetch in model.test.ts");
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const baseRequest = (overrides: Partial<ModelRequest> = {}): ModelRequest => ({
  messages: [
    { role: "system", text: "You are a host." },
    { role: "user", text: "Look around." },
  ],
  tools: [
    {
      name: "look",
      description: "Read an item.",
      input: { type: "object", properties: { ref: { type: "string" } } },
    },
  ],
  toolChoice: "auto",
  signal: new AbortController().signal,
  ...overrides,
});

const baseResult = (
  overrides: Partial<TextGenerationResult> = {},
): TextGenerationResult => ({
  text: "Fog curls over the pier.",
  finishReason: "stop",
  usage: { inputTokens: 120, cachedInputTokens: 80, outputTokens: 35 },
  ...overrides,
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("modelFromGateway", () => {
  it("maps requests, usage, valid/invalid JSON args, and replays non-object args as {}", async () => {
    const calls: { input: TextGatewayInput; options?: GatewayOptions }[] = [];
    const gateway: TextGateway = {
      async generateText(input, options) {
        calls.push({ input, options });
        return baseResult({
          text: "",
          toolCalls: [
            { id: "c1", name: "look", arguments: '{"ref":"mist-harbor#pier"}' },
            { id: "c2", name: "look", arguments: "{not valid json" },
            { id: "c3", name: "look", arguments: '"text"' },
            { id: "c4", name: "look", arguments: "null" },
          ],
        });
      },
    };

    const model = modelFromGateway(gateway, "story", {
      env: { DEEPSEEK_API_KEY: "sk-test-secret-9999" },
    });
    const reply = await model(baseRequest());

    expect(calls).toHaveLength(1);
    expect(calls[0]!.input.presetId).toBe("story");
    expect(calls[0]!.options?.apiKeys).toEqual({
      deepseek: "sk-test-secret-9999",
    });
    expect(calls[0]!.options?.allowFallback).toBe(false);
    expect(calls[0]!.options?.transportRetry).toBe(false);
    expect(calls[0]!.options?.requestBudget?.maxAttempts).toBe(2);
    expect(reply.usage).toEqual({ input: 120, cachedInput: 80, output: 35 });
    expect(reply.toolCalls).toEqual([
      { id: "c1", name: "look", input: { ref: "mist-harbor#pier" } },
      { id: "c2", name: "look", input: "{not valid json" },
      { id: "c3", name: "look", input: "text" },
      { id: "c4", name: "look", input: null },
    ]);

    // Replay those calls back to the provider: objects stay JSON objects, anything else becomes "{}".
    await model(
      baseRequest({
        messages: [
          { role: "system", text: "sys" },
          { role: "assistant", text: "", toolCalls: reply.toolCalls },
          { role: "tool", callId: "c1", text: "ok" },
          { role: "tool", callId: "c2", text: "err" },
          { role: "tool", callId: "c3", text: "err" },
          { role: "tool", callId: "c4", text: "err" },
        ],
      }),
    );
    expect(calls[1]!.input.messages[1]!.toolCalls).toEqual([
      { id: "c1", name: "look", arguments: '{"ref":"mist-harbor#pier"}' },
      { id: "c2", name: "look", arguments: "{}" },
      { id: "c3", name: "look", arguments: "{}" },
      { id: "c4", name: "look", arguments: "{}" },
    ]);
  });

  it("round-trips reasoningContent and providerContinuation unchanged", async () => {
    const seen: TextGatewayInput[] = [];
    const providerCont = {
      protocol: "openai-responses-v1",
      model: "gpt-5",
      items: [{ type: "reasoning", encrypted_content: "opaque-blob" }],
    };
    const gateway: TextGateway = {
      async generateText(input) {
        seen.push(input);
        return baseResult({
          text: "Checked.",
          reasoningContent: "step by step",
          providerContinuation: providerCont,
          toolCalls: [{ id: "c1", name: "look", arguments: '{"ref":"a"}' }],
        });
      },
    };

    const model = modelFromGateway(gateway, "story", { env: {} });
    const first = await model(baseRequest());
    expect(first.continuation).toEqual({
      reasoningContent: "step by step",
      providerContinuation: providerCont,
    });

    await model(
      baseRequest({
        messages: [
          { role: "system", text: "sys" },
          {
            role: "assistant",
            text: first.text,
            toolCalls: first.toolCalls,
            continuation: first.continuation,
          },
          { role: "tool", callId: "c1", text: "Pier notes." },
        ],
      }),
    );

    const assistantMsg = seen[1]!.messages[1]!;
    expect(assistantMsg.reasoningContent).toBe("step by step");
    expect(assistantMsg.providerContinuation).toEqual(providerCont);
  });

  it("maps toolChoice, remembers forced-tool refusal, and notifies onRequest for retries", async () => {
    const inputs: TextGatewayInput[] = [];
    let requestHooks = 0;
    const gateway: TextGateway = {
      resolveSlot() {
        return {
          protocol: "openai-chat-v1",
          metadata: {},
          capability: {
            input: ["text"],
            output: ["text"],
            features: ["function_calling"],
          },
        };
      },
      async generateText(input, options) {
        options?.requestBudget?.onAttempt?.();
        inputs.push(input);
        if (input.defaults?.toolChoice) {
          throw new Error("400: tool_choice forced function is not supported");
        }
        return baseResult();
      },
    };

    const model = modelFromGateway(gateway, "keeper", {
      env: {},
      onRequest: () => {
        requestHooks += 1;
      },
    });

    await model(baseRequest({ toolChoice: { tool: "look" } }));
    expect(inputs[0]!.defaults).toEqual({ toolChoice: { name: "look" } });
    expect(inputs[1]!.defaults).toBeUndefined();
    expect(requestHooks).toBe(2);

    await model(baseRequest({ toolChoice: { tool: "look" } }));
    expect(inputs).toHaveLength(3);
    expect(inputs[2]!.defaults).toBeUndefined();
    expect(requestHooks).toBe(3);

    await model(baseRequest({ toolChoice: "none" }));
    expect(inputs[3]!.tools).toBeUndefined();

    const any = modelFromGateway(gateway, "story", { env: {} });
    await any(baseRequest({ toolChoice: "required" }));
    expect(inputs.splice(4).map((i) => i.defaults)).toEqual([
      { toolChoice: "required" },
      undefined,
    ]);

    const anthropicGateway: TextGateway = {
      resolveSlot() {
        return { protocol: "anthropic-messages-v1", metadata: {} };
      },
      async generateText(input) {
        inputs.push(input);
        return baseResult();
      },
    };
    const model3 = modelFromGateway(anthropicGateway, "story", { env: {} });
    await model3(
      baseRequest({
        toolChoice: "none",
        messages: [
          {
            role: "assistant",
            text: "",
            toolCalls: [{ id: "c1", name: "look", input: {} }],
          },
          { role: "tool", callId: "c1", text: "done" },
        ],
      }),
    );
    expect(inputs[4]!.tools).toHaveLength(1);
    expect(inputs[4]!.providerRequestMetadata).toEqual({
      tool_choice: { type: "none" },
    });
  });

  it("streams only for somebody who reads along, and starts the text over when the reply breaks off", async () => {
    const usage = { inputTokens: 5, outputTokens: 7 };
    const streams: StreamEvent[][] = [
      [{ type: "text-delta", textDelta: "Fog " }],
      [
        { type: "text-delta", textDelta: "Half" },
        { type: "tool-call", id: "c0", name: "look", arguments: "{}" },
        { type: "stream-reset" },
        { type: "text-delta", textDelta: "The " },
        { type: "reasoning-delta", reasoningDelta: "hidden" },
        { type: "text-delta", textDelta: "bell." },
        { type: "tool-call", id: "c1", name: "look", arguments: '{"ref":"a"}' },
        { type: "done", finishReason: "stop", usage, reasoningContent: "r" },
      ],
    ];
    let generated = 0;
    let requestHooks = 0;
    const gateway: TextGateway = {
      async generateText() {
        generated++;
        return baseResult();
      },
      async *streamText(_input, options) {
        options?.requestBudget?.onAttempt?.();
        const events = streams.shift()!;
        yield* events;
        if (streams.length > 0)
          throw new AiProviderError({
            code: "PROVIDER_ERROR",
            message: "connection lost",
            provider: "mock",
            retriable: true,
          });
      },
    };
    const model = modelFromGateway(gateway, "story", {
      env: {},
      onRequest: () => {
        requestHooks++;
      },
    });
    const seen: string[] = [];
    const reply = await model(
      baseRequest({ onText: (soFar) => seen.push(soFar) }),
    );
    expect(seen).toEqual(["Fog ", "Half", "The ", "The bell."]);
    expect(reply).toMatchObject({
      text: "The bell.",
      toolCalls: [{ id: "c1", name: "look", input: { ref: "a" } }],
      continuation: { reasoningContent: "r" },
      usage: { input: 5, output: 7 },
    });
    expect(requestHooks).toBe(2);
    expect(waits).toEqual([1_000]);
    expect(generated).toBe(0);

    await model(baseRequest());
    expect(generated).toBe(1);
  });

  it("checks aborted signal before calling onRequest and scrubs API keys from errors", async () => {
    let hooks = 0;
    const secret = "sk-live-do-not-leak-abcdef1234";
    const gateway: TextGateway = {
      async generateText(_input, options) {
        options?.requestBudget?.onAttempt?.();
        throw new ModelError(`Upstream rejected Bearer ${secret}`, 401);
      },
    };
    const model = modelFromGateway(gateway, "story", {
      env: { OPENAI_API_KEY: secret },
      onRequest: () => {
        hooks += 1;
      },
    });

    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    await expect(model(baseRequest({ signal: ac.signal }))).rejects.toThrow(
      /cancelled/,
    );
    expect(hooks).toBe(0);

    try {
      await model(baseRequest());
      expect.unreachable("should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ModelError);
      expect((err as ModelError).statusCode).toBe(401);
      expect((err as Error).message).toContain("[REDACTED]");
      expect((err as Error).message).not.toContain(secret);
    }
    expect(hooks).toBe(1);
  });
});

describe("modelFromSlot with real gateway + in-memory transport", () => {
  function writeConfig(tomlBody: string): string {
    const dir = makeTempDir();
    const tomlPath = path.join(dir, "slots.toml");
    writeFileSync(tomlPath, tomlBody, "utf-8");
    return tomlPath;
  }

  it("validates slots and rejects non-text (e.g. image) slots in inspectSlot and modelFromSlot", () => {
    const tomlPath = writeConfig(`
[covel.story]
provider = "openai"
model = "gpt-5"
baseUrl = "https://provider.example/v1"
protocol = "openai-chat-v1"

[covel.paint]
provider = "openai"
model = "gpt-image-1"
baseUrl = "https://provider.example/v1"
output = ["image"]
`);

    expect(inspectSlot("story", tomlPath)).toEqual({
      slot: "story",
      provider: "openai",
      model: "gpt-5",
      protocol: "openai-chat-v1",
    });
    expect(() => inspectSlot("paint", tomlPath)).toThrow(
      /does not support text/i,
    );
    expect(() => modelFromSlot("paint", tomlPath)).toThrow(
      /does not support text/i,
    );
    expect(() => modelFromSlot("missing", tomlPath)).toThrow(
      /Unknown model slot "missing"/,
    );
  });

  it("matches wire count 1:1 on 503 x3 (1s + 4s backoff), configured fallback, and the Responses resend", async () => {
    const tomlPath = writeConfig(`
[covel.primary]
provider = "mockp"
model = "chat-a"
baseUrl = "https://primary.example/v1"
protocol = "openai-chat-v1"
features = ["function_calling"]
fallback = "backup"

[covel.backup]
provider = "mockp"
model = "chat-b"
baseUrl = "https://backup.example/v1"
protocol = "openai-chat-v1"
features = ["function_calling"]

[covel.resp]
provider = "mockp"
model = "o3-test"
baseUrl = "https://resp.example/v1"
protocol = "openai-responses-v1"
features = ["function_calling"]

[covel.resp-cap]
provider = "mockp"
model = "o3-cap-test"
baseUrl = "https://resp-cap.example/v1"
protocol = "openai-responses-v1"
features = ["function_calling"]
`);

    // 1. 503 three times -> bridge retries twice (1s, 4s), total 3 wire calls == 3 onRequest hooks, never touches backup.
    const urls1: string[] = [];
    let hooks1 = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      urls1.push(url);
      return jsonResponse({ error: { message: "unavailable" } }, 503);
    });
    const m1 = modelFromSlot("primary", tomlPath, {
      env: { MOCKP_API_KEY: "test-key" },
      onRequest: () => {
        hooks1 += 1;
      },
    });
    const err1 = await m1(baseRequest()).catch((e: unknown) => e);
    expect(waits).toEqual([1_000, 4_000]);
    expect(err1).toBeInstanceOf(ModelError);
    expect((err1 as Error).message).toContain("503");
    expect((err1 as ModelError).statusCode).toBe(503);
    expect(urls1).toHaveLength(3);
    expect(hooks1).toBe(3);
    expect(urls1.every((u) => u.startsWith("https://primary.example"))).toBe(
      true,
    );

    // 2. Non-retryable 401/402/403/429 never repeat and never fall back to backup.
    for (const status of [401, 402, 403, 429]) {
      const urls: string[] = [];
      let hooks = 0;
      vi.stubGlobal("fetch", async (url: string) => {
        urls.push(url);
        return jsonResponse({ error: { message: `status ${status}` } }, status);
      });
      const m = modelFromSlot("primary", tomlPath, {
        env: { MOCKP_API_KEY: "test-key" },
        onRequest: () => {
          hooks += 1;
        },
      });
      const err = await m(baseRequest()).catch((e: unknown) => e);
      expect((err as ModelError).statusCode).toBe(status);
      expect(urls).toHaveLength(1);
      expect(hooks).toBe(1);
    }

    // 3. A model that refuses encrypted reasoning still answers: the adapter sends
    // the request again without it, and that second send is counted too.
    const respUrls: string[] = [];
    const respBodies: Record<string, unknown>[] = [];
    let respHooks = 0;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      respUrls.push(url);
      if (typeof init?.body === "string") {
        respBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      if (respBodies.at(-1)?.include === undefined)
        return jsonResponse({
          id: "resp_1",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "The pier is empty." }],
            },
          ],
        });
      return jsonResponse(
        {
          error: {
            message:
              "Unknown value 'reasoning.encrypted_content' for parameter 'include'",
          },
        },
        400,
      );
    });
    const mResp = modelFromSlot("resp", tomlPath, {
      env: { MOCKP_API_KEY: "test-key" },
      onRequest: () => {
        respHooks += 1;
      },
    });
    expect((await mResp(baseRequest())).text).toBe("The pier is empty.");
    expect(respBodies[0]?.include).toContain("reasoning.encrypted_content");
    expect(respUrls).toHaveLength(2);
    expect(respHooks).toBe(2);

    // 4. Cap reached before the Responses internal resend stops the 2nd send and propagates the cap error verbatim.
    const capRespUrls: string[] = [];
    let capRespAllowed = 1;
    class CapError extends Error {
      readonly code = "CAP";
    }
    const respCapErr = new CapError("cap hit on resend");
    vi.stubGlobal("fetch", async (url: string) => {
      capRespUrls.push(url);
      return jsonResponse(
        {
          error: {
            message:
              "Unknown value 'reasoning.encrypted_content' for parameter 'include'",
          },
        },
        400,
      );
    });
    const mRespCap = modelFromSlot("resp-cap", tomlPath, {
      env: { MOCKP_API_KEY: "test-key" },
      onRequest: () => {
        if (capRespAllowed-- <= 0) throw respCapErr;
      },
    });
    const caughtRespCap = await mRespCap(baseRequest()).catch(
      (e: unknown) => e,
    );
    expect(caughtRespCap).toBe(respCapErr);
    expect(capRespUrls).toHaveLength(1);
  });

  it("sends one streaming request for a reader and one plain request that forces any tool", async () => {
    const tomlPath = writeConfig(`
[covel.primary]
provider = "mockp"
model = "chat-a"
baseUrl = "https://primary.example/v1"
protocol = "openai-chat-v1"
features = ["function_calling"]
`);
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      const message = { role: "assistant", content: "Fog." };
      const usage = { prompt_tokens: 3, completion_tokens: 2 };
      if (!body.stream)
        return jsonResponse({
          choices: [{ index: 0, message, finish_reason: "stop" }],
          usage,
        });
      const chunks = [
        { choices: [{ index: 0, delta: { content: "Fo" } }] },
        { choices: [{ index: 0, delta: { content: "g." } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
      ].map((c) => `data: ${JSON.stringify(c)}\n\n`);
      return new Response([...chunks, "data: [DONE]\n\n"].join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    });
    let hooks = 0;
    const model = modelFromSlot("primary", tomlPath, {
      env: { MOCKP_API_KEY: "test-key" },
      onRequest: () => {
        hooks += 1;
      },
    });
    const seen: string[] = [];
    const streamed = await model(
      baseRequest({ onText: (soFar) => seen.push(soFar) }),
    );
    const plain = await model(baseRequest({ toolChoice: "required" }));
    expect(seen).toEqual(["Fo", "Fog."]);
    expect(streamed).toEqual(plain);
    expect(streamed).toMatchObject({
      text: "Fog.",
      usage: { input: 3, output: 2 },
    });
    expect(bodies.map((b) => [Boolean(b.stream), b.tool_choice])).toEqual([
      [true, "auto"],
      [false, "required"],
    ]);
    expect(hooks).toBe(2);
  });

  it("stops waiting immediately when req.signal aborts during retry backoff", async () => {
    const tomlPath = writeConfig(`
[covel.story]
provider = "mockp"
model = "chat-a"
baseUrl = "https://primary.example/v1"
protocol = "openai-chat-v1"
features = ["function_calling"]
`);
    let hooks = 0;
    vi.stubGlobal("fetch", async () =>
      jsonResponse({ error: { message: "boom" } }, 503),
    );
    const m = modelFromSlot("story", tomlPath, {
      env: { MOCKP_API_KEY: "test-key" },
      onRequest: () => {
        hooks += 1;
      },
    });
    const ac = new AbortController();
    onWait = () => ac.abort(new Error("user aborted"));
    const err = await m(baseRequest({ signal: ac.signal })).catch(
      (e: unknown) => e,
    );
    expect((err as Error).name).toBe("AbortError");
    expect(hooks).toBe(1);
  });

  it("repeats a lost connection and passes a timeout through as it is", async () => {
    const tomlPath = writeConfig(`
[covel.story]
provider = "mockp"
model = "chat-a"
baseUrl = "https://primary.example/v1"
protocol = "openai-chat-v1"
features = ["function_calling"]
`);
    let hooks = 0;
    const m = modelFromSlot("story", tomlPath, {
      env: { MOCKP_API_KEY: "test-key" },
      onRequest: () => {
        hooks += 1;
      },
    });

    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      });
    });
    await expect(m(baseRequest())).rejects.toThrow("ECONNRESET");
    expect(hooks).toBe(3);

    // The reason of a timed-out signal is a DOMException with a read-only name.
    vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
    const timedOut = await m(
      baseRequest({ signal: AbortSignal.timeout(20) }),
    ).catch((e: unknown) => e);
    expect((timedOut as Error).name).toBe("TimeoutError");
  });

  it("connects evaluation slots as DecisionModel with onRefusal: omit, text slots as Model, and shares retry/counting/redaction", async () => {
    const tomlPath = writeConfig(`
[covel.story]
provider = "openai"
model = "gpt-5"
baseUrl = "https://provider.example/v1"
protocol = "openai-chat-v1"

[covel.eval]
provider = "openai"
model = "gpt-6-luna"
baseUrl = "https://eval.example/v1"
protocol = "openai-decisions-v1"

[covel.eval-batched]
provider = "openai"
model = "gpt-6-luna"
baseUrl = "https://eval.example/v1"
protocol = "openai-decisions-v1"
maxQuestions = 2

[covel.paint]
provider = "openai"
model = "gpt-image-1"
baseUrl = "https://provider.example/v1"
output = ["image"]
`);

    // inspectSlot rejects evaluation slots; inspectJudgeSlot accepts both evaluation and text slots!
    expect(() => inspectSlot("eval", tomlPath)).toThrow(
      /does not support text/i,
    );
    expect(inspectJudgeSlot("eval", tomlPath)).toEqual({
      slot: "eval",
      provider: "openai",
      model: "gpt-6-luna",
      protocol: "openai-decisions-v1",
    });
    expect(inspectJudgeSlot("story", tomlPath)).toEqual({
      slot: "story",
      provider: "openai",
      model: "gpt-5",
      protocol: "openai-chat-v1",
    });
    expect(() => inspectJudgeSlot("paint", tomlPath)).toThrow(
      /does not support evaluate or text/i,
    );

    // Text slot returns a Model function; evaluation slot returns a DecisionModel with .decide()!
    const textJudge = judgeFromSlot("story", tomlPath);
    expect(typeof textJudge).toBe("function");

    const secret = "sk-eval-secret-98765";
    let evalHooks = 0;
    const evalJudge = judgeFromSlot("eval", tomlPath, {
      env: { OPENAI_API_KEY: secret },
      onRequest: () => {
        evalHooks += 1;
      },
    });
    expect(typeof evalJudge).toBe("object");
    if (typeof evalJudge === "function")
      expect.unreachable("expected DecisionModel");

    // First attempt returns 503 (retries via shared retry loop); second succeeds with 1 refused question + 1 answered question!
    let fetchCalls = 0;
    vi.stubGlobal("fetch", async () => {
      fetchCalls++;
      if (fetchCalls === 1) {
        return jsonResponse({ error: { message: "try again" } }, 503);
      }
      return jsonResponse({
        model: "gpt-6-luna",
        answers: [
          { name: "e0", type: "predicate", probability: 0.93 },
          { name: "e1", type: "refusal", refusal: "policy" },
        ],
        usage: {
          input_tokens: 50,
          output_tokens: 0,
          input_tokens_details: { cached_tokens: 10 },
        },
      });
    });

    const reply = await evalJudge.decide({
      state: {
        earlier: "(the game begins)",
        player_words: "Ring bell",
        story_of_this_turn: "The bell rings.",
      },
      questions: {
        e0: { kind: "boolean", text: "Did the bell ring?" },
        e1: { kind: "boolean", text: "Did the second thing happen?" },
      },
      signal: new AbortController().signal,
    });
    expect(fetchCalls).toBe(2);
    expect(evalHooks).toBe(2);
    expect(waits).toEqual([1_000]);
    // Refusing e1 omits ONLY e1 while preserving e0!
    expect(reply.answers).toEqual({
      e0: { kind: "boolean", probability: 0.93 },
    });
    expect(reply.answers.e1).toBeUndefined();
    expect(reply.usage).toEqual({ input: 50, cachedInput: 10, output: 0 });

    // decisionModelFromGateway scrubs API keys on 401 without retrying and passes onRefusal: "omit".
    const seenInputs: unknown[] = [];
    let dmHooks = 0;
    const fakeGateway: EvaluationGateway = {
      async evaluate(input, options) {
        options?.requestBudget?.onAttempt?.();
        seenInputs.push(input);
        throw new ModelError(`Rejected Bearer ${secret}`, 401);
      },
    };
    const dm = decisionModelFromGateway(fakeGateway, "eval", {
      env: { OPENAI_API_KEY: secret },
      onRequest: () => {
        dmHooks += 1;
      },
    });
    const err = await dm
      .decide({
        state: {
          earlier: "(the game begins)",
          player_words: "Go",
          story_of_this_turn: "Go.",
        },
        questions: {
          q1: {
            kind: "choice",
            text: "Pick",
            options: { none: "No", case_1: "Yes" },
          },
        },
        signal: new AbortController().signal,
      })
      .catch((e: unknown) => e);
    expect(dmHooks).toBe(1);
    expect(seenInputs[0]).toMatchObject({
      presetId: "eval",
      onRefusal: "omit",
    });
    expect((err as ModelError).statusCode).toBe(401);
    expect((err as Error).message).toContain("[REDACTED]");
    expect((err as Error).message).not.toContain(secret);

    // Real fetch batching: 5 questions with maxQuestions = 2 sends 3 HTTP requests (2, 2, 1) and counts 3 hooks.
    const batchSizes: number[] = [];
    let batchHooks = 0;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        questions: { name: string }[];
      };
      batchSizes.push(body.questions.length);
      return jsonResponse({
        model: "gpt-6-luna",
        answers: body.questions.map((q) => ({
          name: q.name,
          type: "predicate",
          probability: 0.9,
        })),
        usage: { input_tokens: 10, output_tokens: 0 },
      });
    });
    const batchedJudge = judgeFromSlot("eval-batched", tomlPath, {
      env: { OPENAI_API_KEY: secret },
      onRequest: () => {
        batchHooks += 1;
      },
    });
    if (typeof batchedJudge === "function")
      expect.unreachable("expected DecisionModel");
    const fiveQuestions = Object.fromEntries(
      [1, 2, 3, 4, 5].map((i) => [
        `q${i}`,
        { kind: "boolean" as const, text: `Question ${i}?` },
      ]),
    );
    const batchedReply = await batchedJudge.decide({
      state: { story_of_this_turn: "Go." },
      questions: fiveQuestions,
      signal: new AbortController().signal,
    });
    expect(batchSizes).toEqual([2, 2, 1]);
    expect(batchHooks).toBe(3);
    expect(Object.keys(batchedReply.answers).sort()).toEqual([
      "q1",
      "q2",
      "q3",
      "q4",
      "q5",
    ]);

    // Cap = 2 on a 3-batch evaluation: stops at 2 requests, never sends the 3rd, and rethrows verbatim without retrying!
    let cappedSent = 0;
    let allowed = 2;
    const batchCapErr = Object.assign(new Error(`cap hit ${secret}`), {
      tag: "verbatim",
    });
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      cappedSent += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        questions: { name: string }[];
      };
      return jsonResponse({
        model: "gpt-6-luna",
        answers: body.questions.map((q) => ({
          name: q.name,
          type: "predicate",
          probability: 0.9,
        })),
        usage: { input_tokens: 10, output_tokens: 0 },
      });
    });
    const cappedJudge = judgeFromSlot("eval-batched", tomlPath, {
      env: { OPENAI_API_KEY: secret },
      onRequest: () => {
        if (allowed-- <= 0) throw batchCapErr;
      },
    });
    if (typeof cappedJudge === "function")
      expect.unreachable("expected DecisionModel");
    const caughtCap = await cappedJudge
      .decide({
        state: { story_of_this_turn: "Go." },
        questions: fiveQuestions,
        signal: new AbortController().signal,
      })
      .catch((e: unknown) => e);
    expect(caughtCap).toBe(batchCapErr);
    expect(cappedSent).toBe(2);

    // Protocol default maxQuestions (400 on openai-decisions-v1): 401 questions send 2 requests (400 + 1) and count 2.
    const defaultBatchSizes: number[] = [];
    let defaultBatchHooks = 0;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        questions: { name: string }[];
      };
      defaultBatchSizes.push(body.questions.length);
      return jsonResponse({
        model: "gpt-6-luna",
        answers: body.questions.map((q) => ({
          name: q.name,
          type: "predicate",
          probability: 0.1,
        })),
        usage: { input_tokens: 10, output_tokens: 0 },
      });
    });
    const defaultBatched = judgeFromSlot("eval", tomlPath, {
      env: { OPENAI_API_KEY: secret },
      onRequest: () => {
        defaultBatchHooks += 1;
      },
    });
    if (typeof defaultBatched === "function")
      expect.unreachable("expected DecisionModel");
    await defaultBatched.decide({
      state: { story_of_this_turn: "Go." },
      questions: Object.fromEntries(
        Array.from({ length: 401 }, (_, i) => [
          `q${i}`,
          { kind: "boolean" as const, text: `?` },
        ]),
      ),
      signal: new AbortController().signal,
    });
    expect(defaultBatchSizes).toEqual([400, 1]);
    expect(defaultBatchHooks).toBe(2);

    // Pre-wire failure (CONFIG_ERROR before postJson) never charges onRequest!
    let preWireHooks = 0;
    const badReqJudge = judgeFromSlot("eval", tomlPath, {
      env: { OPENAI_API_KEY: secret },
      onRequest: () => {
        preWireHooks += 1;
      },
    });
    if (typeof badReqJudge === "function")
      expect.unreachable("expected DecisionModel");
    await expect(
      badReqJudge.decide({
        state: { story_of_this_turn: "Go." },
        questions: {
          q0: { kind: "choice", text: "?", options: { only_one: "A" } },
        },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
    expect(preWireHooks).toBe(0);

    // Refusing the only question leaves it unanswered; the judge did not fail.
    vi.stubGlobal("fetch", async () =>
      jsonResponse({
        model: "gpt-6-luna",
        answers: [{ name: "e0", type: "refusal", refusal: "policy" }],
        usage: { input_tokens: 5, output_tokens: 0 },
      }),
    );
    const refused = await evalJudge.decide({
      state: { story_of_this_turn: "Go." },
      questions: { e0: { kind: "boolean", text: "?" } },
      signal: new AbortController().signal,
    });
    expect(refused.answers).toEqual({});
  });
});
