import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GatewayOptions, TextGenerationResult } from "@covel/ai-provider";
import type { ModelRequest } from "@covel/core";
import {
  inspectSlot,
  modelFromGateway,
  modelFromSlot,
  type TextGateway,
  type TextGatewayInput,
} from "../src/model.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "covel-model-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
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

describe("modelFromGateway", () => {
  it("maps requests, usage, valid JSON args, and malformed JSON args as raw strings", async () => {
    const calls: { input: TextGatewayInput; options?: GatewayOptions }[] = [];
    const gateway: TextGateway = {
      async generateText(input, options) {
        calls.push({ input, options });
        return baseResult({
          text: "",
          toolCalls: [
            { id: "c1", name: "look", arguments: '{"ref":"mist-harbor#pier"}' },
            { id: "c2", name: "look", arguments: "{not valid json" },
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
    expect(reply.usage).toEqual({ input: 120, cachedInput: 80, output: 35 });
    expect(reply.toolCalls).toEqual([
      { id: "c1", name: "look", input: { ref: "mist-harbor#pier" } },
      { id: "c2", name: "look", input: "{not valid json" },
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
    expect(assistantMsg.toolCalls).toEqual([
      { id: "c1", name: "look", arguments: '{"ref":"a"}' },
    ]);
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
      async generateText(input) {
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

    // 1. First forced tool call fails, retries with auto -> 2 gateway requests & 2 onRequest hooks.
    await model(baseRequest({ toolChoice: { tool: "look" } }));
    expect(inputs[0]!.defaults).toEqual({ toolChoice: { name: "look" } });
    expect(inputs[1]!.defaults).toBeUndefined();
    expect(inputs[1]!.tools).toHaveLength(1);
    expect(requestHooks).toBe(2);

    // 2. Subsequent forced call remembers the refusal -> straight to auto (1 request only).
    await model(baseRequest({ toolChoice: { tool: "look" } }));
    expect(inputs).toHaveLength(3);
    expect(inputs[2]!.defaults).toBeUndefined();
    expect(requestHooks).toBe(3);

    // 3. toolChoice: "none" without tool history omits tools.
    await model(baseRequest({ toolChoice: "none" }));
    expect(inputs[3]!.tools).toBeUndefined();
    expect(inputs[3]!.defaults).toBeUndefined();

    // 4. Provider without function_calling capability does not force toolChoice.
    const noToolsGateway: TextGateway = {
      resolveSlot() {
        return {
          protocol: "openai-chat-v1",
          metadata: {},
          capability: {
            input: ["text"],
            output: ["text"],
            features: ["streaming"],
          },
        };
      },
      async generateText(input) {
        inputs.push(input);
        return baseResult();
      },
    };
    const model2 = modelFromGateway(noToolsGateway, "story", { env: {} });
    await model2(baseRequest({ toolChoice: { tool: "look" } }));
    expect(inputs[4]!.defaults).toBeUndefined();

    // 5. Anthropic with prior tool history keeps tools + tool_choice: none.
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
    expect(inputs[5]!.tools).toHaveLength(1);
    expect(inputs[5]!.providerRequestMetadata).toEqual({
      tool_choice: { type: "none" },
    });
  });

  it("scrubs environment API keys from provider errors", async () => {
    const secret = "sk-live-do-not-leak-abcdef1234";
    const gateway: TextGateway = {
      async generateText() {
        throw new Error(`Upstream 401 rejected Bearer ${secret} on request`);
      },
    };
    const model = modelFromGateway(gateway, "story", {
      env: { OPENAI_API_KEY: secret },
    });

    await expect(model(baseRequest())).rejects.toThrow(/\[REDACTED\]/);
    await expect(model(baseRequest())).rejects.not.toThrow(secret);
  });
});

describe("modelFromSlot", () => {
  it("loads slots from an llm.toml file and rejects unknown slots", () => {
    const dir = makeTempDir();
    const tomlPath = path.join(dir, "llm.toml");
    writeFileSync(
      tomlPath,
      `
[covel.story]
provider = "deepseek"
model = "deepseek-chat"
baseUrl = "https://api.deepseek.com"
protocol = "openai-chat-v1"
`,
      "utf-8",
    );

    expect(inspectSlot("story", tomlPath)).toEqual({
      slot: "story",
      provider: "deepseek",
      model: "deepseek-chat",
    });
    const model = modelFromSlot("story", tomlPath);
    expect(typeof model).toBe("function");
    expect(() => modelFromSlot("missing", tomlPath)).toThrow(
      /Unknown model slot "missing".*story/,
    );
    expect(() =>
      modelFromSlot("story", path.join(dir, "does-not-exist.toml")),
    ).toThrow(/not found/i);
  });
});
