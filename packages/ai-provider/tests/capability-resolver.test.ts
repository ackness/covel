import { afterEach, describe, expect, it } from "vitest";

import {
  createModelDatabase,
  modelLookupCandidates,
  resolveCapabilityDetails,
  setModelDatabase,
  type ModelDbFile,
} from "../src/index.js";

afterEach(() => setModelDatabase(null));

describe("model identity resolution", () => {
  it("preserves exact database cache prices, including zero, instead of prefix defaults", () => {
    const pricing = {
      inputPerMToken: 2,
      outputPerMToken: 10,
      cacheReadPerMToken: 0.2,
      cacheWritePerMToken: 0,
    };
    setModelDatabase(
      createModelDatabase({
        updatedAt: "2026-10-07",
        source: "test",
        count: 1,
        models: {
          "gpt-4o-priced": {
            input: ["text"],
            output: ["text"],
            features: [],
            contextWindow: 128_000,
            maxOutputTokens: 16_384,
            mode: "chat",
            litellmProvider: "openai",
            ...pricing,
          },
        },
      }),
    );
    expect(
      resolveCapabilityDetails("gpt-4o-priced", "openai", "openai-chat-v1"),
    ).toMatchObject({ source: "model-database", capability: { pricing } });
  });
  it("prefers an exact database modality over a curated name prefix", () => {
    setModelDatabase(
      createModelDatabase({
        updatedAt: "2026-10-07T00:00:00.000Z",
        source: "test",
        count: 1,
        models: {
          "gpt-4o-mini-tts": {
            input: ["text"],
            output: ["audio"],
            features: [],
            contextWindow: 0,
            maxOutputTokens: 0,
            mode: "audio_speech",
            litellmProvider: "openai",
          },
        },
      }),
    );
    expect(
      resolveCapabilityDetails("gpt-4o-mini-tts", "openai", "openai-chat-v1"),
    ).toMatchObject({
      source: "model-database",
      matchKind: "exact",
      capability: { output: ["audio"] },
    });
  });

  it("keeps an evaluation protocol for evaluation when the model is also a chat model", () => {
    setModelDatabase(
      createModelDatabase({
        updatedAt: "2026-10-07T00:00:00.000Z",
        source: "test",
        count: 1,
        models: {
          "two-endpoints": {
            input: ["text", "image"],
            output: ["text"],
            features: ["function_calling"],
            contextWindow: 128_000,
            maxOutputTokens: 16_384,
            mode: "chat",
            litellmProvider: "openai",
          },
        },
      }),
    );
    expect(
      resolveCapabilityDetails("two-endpoints", "openai", "openai-decisions-v1")
        .capability,
    ).toMatchObject({ output: ["evaluation"], contextWindow: 128_000 });
    expect(
      resolveCapabilityDetails("two-endpoints", "openai", "openai-chat-v1")
        .capability.output,
    ).toEqual(["text"]);
  });

  it.each([
    "openai-chat-v1",
    "openai-responses-v1",
    "anthropic-messages-v1",
  ] as const)("does not invent token capacities from %s", (protocol) => {
    const result = resolveCapabilityDetails(
      "opaque-qa-model",
      "custom",
      protocol,
    );
    expect(result.source).toBe("protocol-default");
    expect(result.capability.contextWindow).toBeUndefined();
    expect(result.capability.maxOutputTokens).toBeUndefined();
    expect(
      resolveCapabilityDetails("opaque-qa-model", "custom", protocol, {
        contextWindow: 16384,
        maxOutputTokens: 8192,
      }).capability,
    ).toMatchObject({ contextWindow: 16384, maxOutputTokens: 8192 });
  });
  it("keeps the routed model id and adds namespace/model-name candidates", () => {
    expect(modelLookupCandidates("openai/gpt-5.6-sol", "openai")).toEqual([
      "openai/gpt-5.6-sol",
      "gpt-5.6-sol",
    ]);

    expect(
      modelLookupCandidates("openai/deepseek/deepseek-v4-flash", "openai"),
    ).toEqual([
      "openai/deepseek/deepseek-v4-flash",
      "deepseek/deepseek-v4-flash",
      "deepseek-v4-flash",
    ]);
  });

  it("recognizes a namespaced DeepSeek model without rewriting the request id", () => {
    const result = resolveCapabilityDetails(
      "deepseek/deepseek-v4-flash",
      "openai",
      "openai-chat-v1",
    );

    expect(result).toMatchObject({
      source: "known",
      matchedModelId: "deepseek-v4-flash",
      matchKind: "model-name",
      pricingKind: "reference",
    });
    expect(result.capability).toMatchObject({
      input: ["text"],
      output: ["text"],
      contextWindow: 1_000_000,
      maxOutputTokens: 384_000,
      pricing: { inputPerMToken: 0.14, outputPerMToken: 0.28 },
    });
    expect(result.capability.features).toEqual(
      expect.arrayContaining(["function_calling", "reasoning"]),
    );
  });

  it("reports the database key and reference pricing for aggregator matches", () => {
    const data: ModelDbFile = {
      updatedAt: "2026-08-14T00:00:00.000Z",
      source: "test",
      count: 1,
      models: {
        "openai/gpt-example": {
          input: ["text", "image"],
          output: ["text"],
          features: ["vision"],
          contextWindow: 128_000,
          maxOutputTokens: 16_000,
          mode: "chat",
          litellmProvider: "openai",
          inputPerMToken: 2,
          outputPerMToken: 8,
        },
      },
    };
    setModelDatabase(createModelDatabase(data));

    const result = resolveCapabilityDetails(
      "openai/gpt-example",
      "openai",
      "openai-chat-v1",
    );

    expect(result).toMatchObject({
      source: "model-database",
      matchedModelId: "openai/gpt-example",
      matchKind: "exact",
      pricingKind: "provider",
    });
    expect(result.capability.input).toEqual(["text", "image"]);
  });

  it("marks protocol defaults as unrecognized", () => {
    const result = resolveCapabilityDetails(
      "vendor/brand-new-model",
      "openai",
      "openai-chat-v1",
    );

    expect(result).toMatchObject({
      source: "protocol-default",
      pricingKind: "unknown",
    });
    expect(result.matchedModelId).toBeUndefined();
  });

  it("requires a version delimiter for prefix matches and ignores namespace substrings", () => {
    setModelDatabase(
      createModelDatabase({
        updatedAt: "2026-11-29T00:00:00.000Z",
        source: "test",
        count: 2,
        models: {
          "aiml/flux/dev": {
            input: ["text"],
            output: ["image"],
            features: [],
            contextWindow: 0,
            maxOutputTokens: 0,
            mode: "image_generation",
          },
          "openai/gpt-example": {
            input: ["text"],
            output: ["text"],
            features: ["streaming"],
            contextWindow: 128_000,
            maxOutputTokens: 16_000,
            mode: "chat",
          },
        },
      }),
    );

    expect(
      resolveCapabilityDetails(
        "devin/swe-2-flash",
        "default",
        "openai-chat-v1",
      ),
    ).toMatchObject({
      source: "protocol-default",
      capability: { output: ["text"] },
    });
    expect(
      resolveCapabilityDetails("device-1", "default", "openai-chat-v1"),
    ).toMatchObject({
      source: "protocol-default",
      capability: { output: ["text"] },
    });
    expect(
      resolveCapabilityDetails(
        "gpt-example-2026-11-01",
        "openai",
        "openai-chat-v1",
      ),
    ).toMatchObject({
      source: "model-database",
      matchedModelId: "openai/gpt-example",
      matchKind: "prefix",
      capability: { output: ["text"] },
    });
  });
});
