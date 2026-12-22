import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { createLlmRequestBudget } from "@covel/shared";
import {
  createGateway,
  createPresetRegistry,
  createProviderRegistry,
  createSlotRegistry,
  createEvaluationAdapter,
  parseLlmConfig,
  resolveCapability,
  type EvaluationParams,
  type EvaluationQuestions,
} from "../src/index.js";
import {
  ERROR_PREVIEW_MAX_CHARS,
  MAX_JSON_RESPONSE_BYTES,
} from "../src/adapters/http/constants.js";

const config = {
  baseUrl: "https://api.typesafe.ai/v1",
  apiKey: "synthetic-key",
};
const questions = {
  intent: {
    type: "choice",
    instructions: "Classify the action",
    criteria: {
      talk: { action: "conversation" },
      fight: null,
      other: ["unknown"],
    },
  },
  severity: {
    type: "score",
    instructions: "Rate the risk",
    criteria: ["low", "medium", "high"],
  },
  coherent: {
    type: "boolean",
    instructions: "Is the action consistent?",
    criteria: { true: "consistent", false: "contradiction" },
  },
} as const;
const params = {
  model: "jev-latest",
  state: { action: "Talk to the guard" },
  questions,
};
function responseBody() {
  return {
    model: "jev-1.13.0",
    answers: {
      intent: {
        type: "choice",
        choice: "talk",
        probabilities: { talk: 0.8, fight: 0.1, other: 0.1 },
        confidence: 0.7,
      },
      severity: {
        type: "score",
        score: 1,
        probabilities: { "0": 0.33, "1": 0.33, "2": 0.33 },
        legend: { "0": "low", "1": "medium", "2": "high" },
        confidence: 0.01,
      },
      coherent: { type: "noul", noul: 0.92 },
    },
    usage: { input_tokens: 123, output_tokens: 12 },
  };
}
function mockResponse(body: unknown = responseBody()) {
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json(body));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("native TypeSafe System One protocol", () => {
  it.each(["https://api.typesafe.ai", "https://api.typesafe.ai/v1/"])(
    "maps typed questions, preserves probabilities and the actual model via %s",
    async (baseUrl) => {
      const fetchMock = mockResponse();
      const result = await createEvaluationAdapter("typesafe-systemone-v1")
        .evaluate!({ ...config, baseUrl }, params);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.typesafe.ai/v1/systemone",
        expect.objectContaining({ method: "POST", redirect: "manual" }),
      );
      const init = fetchMock.mock.calls[0]![1]!;
      expect(new Headers(init.headers).get("authorization")).toBe(
        "Bearer synthetic-key",
      );
      expect(JSON.parse(init.body as string)).toEqual({
        ...params,
        questions: {
          ...questions,
          coherent: { ...questions.coherent, type: "noul" },
        },
      });
      expect(result.model).toBe("jev-1.13.0");
      expect(result.answers.coherent).toEqual({
        type: "boolean",
        probability: 0.92,
      });
      expect(result.answers.severity.probabilities).toEqual({
        "0": 0.33,
        "1": 0.33,
        "2": 0.33,
      });
      expect(result.providerMetadata).toMatchObject({
        typesafe: { confidence: { intent: 0.7, severity: 0.01 } },
      });
      expect(result.usage).toEqual({ inputTokens: 123, outputTokens: 12 });
      expectTypeOf(result.answers.intent.choice).toEqualTypeOf<
        "talk" | "fight" | "other"
      >();
      expectTypeOf(result.answers.coherent.probability).toEqualTypeOf<number>();
    },
  );

  it.each([
    {},
    { item: { type: "score", criteria: ["one"] } },
    {
      item: {
        type: "score",
        criteria: Array.from({ length: 11 }, () => "level"),
      },
    },
    { item: { type: "choice", criteria: {} } },
    {
      item: {
        type: "choice",
        criteria: Object.fromEntries(
          Array.from({ length: 256 }, (_, i) => [String(i), null]),
        ),
      },
    },
    { item: { type: "boolean", instructions: Number.POSITIVE_INFINITY } },
  ])(
    "rejects invalid questions without network I/O: %j",
    async (invalidQuestions) => {
      const fetchMock = mockResponse();
      await expect(
        createEvaluationAdapter("typesafe-systemone-v1").evaluate!(config, {
          ...params,
          questions: invalidQuestions,
        } as unknown as EvaluationParams),
      ).rejects.toMatchObject({ code: "CONFIG_ERROR" });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    (body: ReturnType<typeof responseBody>) => {
      delete (body.answers as Record<string, unknown>).coherent;
    },
    (body: ReturnType<typeof responseBody>) => {
      body.answers.coherent.noul = 1.1;
    },
    (body: ReturnType<typeof responseBody>) => {
      body.answers.coherent.type = "boolean";
    },
    (body: ReturnType<typeof responseBody>) => {
      body.answers.intent.choice = "unlisted";
    },
    (body: ReturnType<typeof responseBody>) => {
      body.answers.intent.probabilities.talk = 0;
    },
    (body: ReturnType<typeof responseBody>) => {
      delete (body.answers.intent.probabilities as Record<string, number>)
        .other;
    },
    (body: ReturnType<typeof responseBody>) => {
      body.answers.severity.score = 3;
    },
    (body: ReturnType<typeof responseBody>) => {
      body.usage.input_tokens = -1;
    },
  ])("rejects malformed or mismatched responses", async (mutate) => {
    const body = responseBody();
    mutate(body);
    mockResponse(body);
    await expect(
      createEvaluationAdapter("typesafe-systemone-v1").evaluate!(
        config,
        params,
      ),
    ).rejects.toMatchObject({ code: "SCHEMA_VALIDATION_FAILED" });
  });

  it("uses the requested ID and empty usage when optional metadata is absent", async () => {
    mockResponse({ answers: responseBody().answers });
    expect(
      await createEvaluationAdapter("typesafe-systemone-v1").evaluate!(
        config,
        params,
      ),
    ).toMatchObject({
      model: "jev-latest",
      usage: { inputTokens: 0, outputTokens: 0 },
    });
  });

  it.each([401, 422, 429, 529])(
    "preserves HTTP %s even for non-JSON errors",
    async (status) => {
      vi.stubEnv("COVEL_LLM_RETRY_DISABLED", "1");
      const fetchMock = vi
        .fn()
        .mockResolvedValue(new Response("upstream error", { status }));
      vi.stubGlobal("fetch", fetchMock);
      await expect(
        createEvaluationAdapter("typesafe-systemone-v1").evaluate!(
          config,
          params,
        ),
      ).rejects.toMatchObject({
        statusCode: status,
        code: status === 429 ? "RATE_LIMITED" : "PROVIDER_ERROR",
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("uses the existing retry transport for overloads", async () => {
    vi.useFakeTimers();
    const fetchMock = mockResponse();
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 529, headers: { "retry-after": "1" } }),
    );
    const pending = createEvaluationAdapter("typesafe-systemone-v1").evaluate!(
      config,
      params,
    );
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ model: "jev-1.13.0" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects private endpoints and redirects before following them", async () => {
    const fetchMock = mockResponse();
    await expect(
      createEvaluationAdapter("typesafe-systemone-v1").evaluate!(
        { ...config, baseUrl: "https://169.254.169.254" },
        params,
      ),
    ).rejects.toThrow(/not allowed/);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/" },
      }),
    );
    await expect(
      createEvaluationAdapter("typesafe-systemone-v1").evaluate!(
        config,
        params,
      ),
    ).rejects.toThrow(/refusing to follow redirect/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not advertise or send generative requests", async () => {
    const fetchMock = mockResponse();
    const adapter = createEvaluationAdapter("typesafe-systemone-v1");
    await expect(
      adapter.generateText(config, { model: "jev-latest", messages: [] }),
    ).rejects.toMatchObject({ code: "CONFIG_ERROR" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      resolveCapability("jev-latest", "typesafe", "typesafe-systemone-v1"),
    ).toMatchObject({ output: ["evaluation"], features: [] });
  });
});

function setupToml(toml: string) {
  const { aiConfig } = parseLlmConfig(toml);
  const providerRegistry = createProviderRegistry({
    providerDefaults: aiConfig.providers,
  });
  const presetRegistry = createPresetRegistry(aiConfig);
  const slotRegistry = createSlotRegistry();
  slotRegistry.configure({
    slots: {
      evaluation: {
        slotId: "evaluation",
        presetId: "slot-evaluation",
        tag: "evaluation",
      },
    },
  });
  const gateway = createGateway({
    providerRegistry,
    presetRegistry,
    slotRegistry,
  });
  return { gateway, aiConfig, providerRegistry, presetRegistry };
}

function setup(extra = "") {
  return setupToml(`
[covel.evaluation]
provider = "typesafe"
model = "jev-latest"
baseUrl = "https://api.typesafe.ai/v1"
protocol = "typesafe-systemone-v1"
${extra}
`);
}

describe("gateway.evaluate", () => {
  it("routes TOML evaluation slots, binds request keys, and records native requests and usage", async () => {
    const { gateway, aiConfig, providerRegistry } = setup();
    expect(aiConfig.presets[0]).toMatchObject({
      tag: "evaluation",
      supportedModes: ["evaluate"],
    });
    expect(providerRegistry.resolve({ provider: "typesafe" }).protocol).toBe(
      "typesafe-systemone-v1",
    );
    const fetchMock = mockResponse();
    const onProviderRequest = vi.fn();
    const result = await gateway.evaluate(params, {
      apiKeys: { typesafe: "request-fixture" },
      envApiKeys: { typesafe: "env-fixture" },
      onProviderRequest,
    });
    expect(
      new Headers(fetchMock.mock.calls[0]![1]!.headers).get("authorization"),
    ).toBe("Bearer request-fixture");
    expect(result).toMatchObject({ provider: "typesafe", model: "jev-1.13.0" });
    expect(onProviderRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        protocol: "typesafe-systemone-v1",
        complete: true,
        body: expect.objectContaining({
          state: params.state,
          questions: expect.any(Object),
        }),
      }),
    );
    expect(JSON.stringify(onProviderRequest.mock.calls)).not.toContain(
      "request-fixture",
    );
  });

  it("supports another provider using the same wire through a request overlay without leaking env keys", async () => {
    const { gateway, presetRegistry } = setup();
    const fetchMock = mockResponse();
    await gateway.evaluate(
      { ...params, presetId: "custom-evaluation" },
      {
        envApiKeys: { typesafe: "server-secret-fixture" },
        slotOverrides: {
          customPresets: [
            {
              id: "custom-evaluation",
              name: "Custom",
              provider: "typesafe",
              model: "other-model",
              baseUrl: "https://other.example/v1",
              protocol: "typesafe-systemone-v1",
            },
          ],
        },
      },
    );
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "https://other.example/v1/systemone",
    );
    expect(
      new Headers(fetchMock.mock.calls[0]![1]!.headers).has("authorization"),
    ).toBe(false);
    expect(presetRegistry.listPresets()).toHaveLength(1);
  });

  it("uses configured evaluation fallbacks but never falls back after cancellation", async () => {
    vi.stubEnv("COVEL_LLM_RETRY_DISABLED", "1");
    const { gateway } = setup(`fallback = "backup"
[covel.backup]
provider = "other"
model = "another-model"
baseUrl = "https://other.example/v1"
protocol = "typesafe-systemone-v1"`);
    const fetchMock = mockResponse();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 529 }));
    const apiKeys = { typesafe: "fixture-key" };
    expect(await gateway.evaluate(params, { apiKeys })).toMatchObject({
      provider: "other",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockClear();
    const controller = new AbortController();
    let receivedSignal: AbortSignal | null | undefined;
    fetchMock.mockImplementationOnce(async (_url, init) => {
      receivedSignal = init?.signal;
      controller.abort();
      throw controller.signal.reason;
    });
    await expect(
      gateway.evaluate(params, { apiKeys, signal: controller.signal }),
    ).rejects.toThrow();
    expect(receivedSignal?.aborted).toBe(true);
    expect(receivedSignal?.reason).toBe(controller.signal.reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a chat target before sending evaluation data", async () => {
    const { gateway, presetRegistry } = setup();
    presetRegistry.addPreset({
      id: "chat",
      name: "Chat",
      enabled: true,
      provider: "openai",
      model: "chat-model",
      tier: "medium",
      supportedModes: ["text"],
    });
    const fetchMock = mockResponse();
    await expect(
      gateway.evaluate({ ...params, presetId: "chat" }),
    ).rejects.toMatchObject({ code: "CONFIG_ERROR" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("evaluation protocols on shared provider connections", () => {
  it.each([
    [
      "openrouter-decisions-v1",
      "https://openrouter.ai/api/v1",
      "https://openrouter.ai/api/alpha/decisions",
      "typesafe/jev-1.13",
    ],
    [
      "openrouter-decisions-v1",
      "https://router.example/proxy/api/alpha/",
      "https://router.example/proxy/api/alpha/decisions",
      "future/model",
    ],
    [
      "vercel-evaluation-v4",
      "https://ai-gateway.vercel.sh/v1",
      "https://ai-gateway.vercel.sh/v4/ai/evaluation-model",
      "typesafe-ai/jev",
    ],
    [
      "vercel-evaluation-v4",
      "https://gateway.example/proxy/v4/ai/",
      "https://gateway.example/proxy/v4/ai/evaluation-model",
      "future/model",
    ],
    // A base that already points at the evaluation endpoint stays idempotent.
    [
      "openrouter-decisions-v1",
      "https://proxy.example/router/api/alpha/decisions",
      "https://proxy.example/router/api/alpha/decisions",
      "typesafe/jev-1.13",
    ],
    [
      "vercel-evaluation-v4",
      "https://proxy.example/gw/v4/ai/evaluation-model",
      "https://proxy.example/gw/v4/ai/evaluation-model",
      "typesafe-ai/jev",
    ],
    [
      "typesafe-systemone-v1",
      "https://proxy.example/rt/v1/systemone",
      "https://proxy.example/rt/v1/systemone",
      "jev-latest",
    ],
  ] as const)(
    "routes %s via %s without rewriting %s",
    async (protocol, baseUrl, endpoint, model) => {
      const vercel = protocol === "vercel-evaluation-v4";
      const fetchMock = mockResponse(
        vercel
          ? {
              answers: {
                ...responseBody().answers,
                coherent: { type: "boolean", probability: 0.92 },
              },
              rounding: { probabilityDecimals: 2 },
              usage: { inputTokens: 123, outputTokens: 12 },
              providerMetadata: { gateway: { cost: "0.001" } },
            }
          : responseBody(),
      );
      const { gateway } = setup();
      const onProviderRequest = vi.fn();
      const result = await gateway.evaluate(
        { ...params, presetId: "evaluation-model" },
        {
          apiKeys: { connection: "synthetic-key" },
          onProviderRequest,
          slotOverrides: {
            customPresets: [
              {
                id: "evaluation-model",
                name: "Evaluation",
                provider: "connection",
                baseUrl,
                model,
                protocol,
              },
            ],
          },
        },
      );
      expect(fetchMock.mock.calls[0]![0]).toBe(endpoint);
      const init = fetchMock.mock.calls[0]![1]!;
      const headers = new Headers(init.headers);
      expect(headers.get("authorization")).toBe("Bearer synthetic-key");
      expect(JSON.parse(init.body as string)).toEqual({
        ...(!vercel ? { model } : {}),
        state: params.state,
        questions: vercel
          ? questions
          : { ...questions, coherent: { ...questions.coherent, type: "noul" } },
      });
      if (vercel) {
        expect(headers.get("ai-model-id")).toBe(model);
        expect(headers.get("ai-gateway-auth-method")).toBe("api-key");
        expect(headers.get("ai-gateway-protocol-version")).toBe("0.0.1");
        expect(headers.get("ai-evaluation-model-specification-version")).toBe(
          "4",
        );
        expect(result.providerMetadata).toMatchObject({
          gateway: { cost: "0.001" },
        });
      }
      expect(result).toMatchObject({
        provider: "connection",
        usage: { inputTokens: 123, outputTokens: 12 },
        answers: { coherent: { type: "boolean", probability: 0.92 } },
      });
      expect(onProviderRequest).toHaveBeenCalledWith(
        expect.objectContaining({ protocol, complete: true }),
      );
    },
  );

  it.each(["openrouter-decisions-v1", "vercel-evaluation-v4"] as const)(
    "accepts omitted distributions but rejects invalid supplied distributions through %s",
    async (protocol) => {
      const body = {
        answers: {
          intent: { type: "choice", choice: "talk" },
          severity: { type: "score", score: 1.4 },
          coherent:
            protocol === "vercel-evaluation-v4"
              ? { type: "boolean", probability: 0.9 }
              : { type: "noul", noul: 0.9 },
        },
      };
      mockResponse(body);
      const adapter = createEvaluationAdapter(protocol);
      expect(
        (await adapter.evaluate!(config, params)).answers.intent.probabilities,
      ).toBeUndefined();
      mockResponse({
        ...body,
        answers: {
          ...body.answers,
          intent: { ...body.answers.intent, probabilities: { talk: 1.2 } },
        },
      });
      await expect(adapter.evaluate!(config, params)).rejects.toMatchObject({
        code: "SCHEMA_VALIDATION_FAILED",
      });
    },
  );
});

describe("OpenAI Decisions protocol", () => {
  const adapter = createEvaluationAdapter("openai-decisions-v1");
  const openAiParams = { ...params, model: "gpt-6-luna" };
  function decision(overrides: Record<string, unknown> = {}) {
    return {
      model: "gpt-6-luna",
      answers: [
        { type: "predicate", name: "coherent", probability: 0.92 },
        {
          type: "choice",
          name: "intent",
          choice: "talk",
          confidence: 0.7,
          probabilities: [
            { value: "talk", probability: 0.8 },
            { value: "fight", probability: 0.1 },
            { value: "other", probability: 0.1 },
          ],
        },
        {
          type: "score",
          name: "severity",
          score: 0.4,
          confidence: 0.6,
          probabilities: [
            { label: "0", value: 0, probability: 0.7 },
            { label: "1", value: 1, probability: 0.2 },
            { label: "2", value: 2, probability: 0.1 },
          ],
        },
      ],
      usage: {
        input_tokens: 42,
        input_tokens_details: { cached_tokens: 30, cache_write_tokens: 0 },
        output_tokens: 0,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 42,
      },
      ...overrides,
    };
  }

  it.each([
    "https://api.openai.com/v1",
    "https://api.openai.com",
    "https://api.openai.com/v1/decisions/",
    "https://proxy.example/openai/v1",
  ])(
    "posts named questions to the decisions endpoint of %s",
    async (baseUrl) => {
      const fetchMock = mockResponse(decision());
      await adapter.evaluate!({ ...config, baseUrl }, openAiParams);

      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe(
        baseUrl.startsWith("https://proxy")
          ? "https://proxy.example/openai/v1/decisions"
          : "https://api.openai.com/v1/decisions",
      );
      expect(new Headers(init!.headers).get("authorization")).toBe(
        "Bearer synthetic-key",
      );
      expect(JSON.parse(init!.body as string)).toEqual({
        model: "gpt-6-luna",
        input: '{"action":"Talk to the guard"}',
        questions: [
          {
            type: "choice",
            name: "intent",
            instructions: "Classify the action",
            choices: [
              { value: "talk", description: '{"action":"conversation"}' },
              { value: "fight" },
              { value: "other", description: '["unknown"]' },
            ],
          },
          {
            type: "score",
            name: "severity",
            instructions: "Rate the risk",
            levels: [
              { label: "0", description: "low" },
              { label: "1", description: "medium" },
              { label: "2", description: "high" },
            ],
          },
          {
            type: "predicate",
            name: "coherent",
            instructions:
              "Is the action consistent?\n\nCriteria for true:\nconsistent\n\nCriteria for false:\ncontradiction",
          },
        ],
      });
    },
  );

  it("returns the public answers, keyed by question, with cache usage and confidence", async () => {
    mockResponse(decision());
    const result = await adapter.evaluate!(config, openAiParams);

    expect(result.answers).toEqual({
      intent: {
        type: "choice",
        choice: "talk",
        probabilities: { talk: 0.8, fight: 0.1, other: 0.1 },
      },
      severity: {
        type: "score",
        score: 0.4,
        probabilities: { "0": 0.7, "1": 0.2, "2": 0.1 },
      },
      coherent: { type: "boolean", probability: 0.92 },
    });
    expect(result.model).toBe("gpt-6-luna");
    expect(result.usage).toEqual({
      inputTokens: 42,
      outputTokens: 0,
      cachedInputTokens: 30,
      cacheWriteInputTokens: 0,
    });
    expect(result.providerMetadata).toEqual({
      openai: {
        confidence: { intent: 0.7, severity: 0.6 },
        probabilityDecimals: 2,
        scoreDecimals: 2,
      },
    });
  });

  it("sends a plain-text state as it is", async () => {
    const fetchMock = mockResponse(
      decision({
        answers: [{ type: "predicate", name: "damaged", probability: 0.95 }],
      }),
    );
    await adapter.evaluate!(config, {
      model: "gpt-6-luna",
      state: "The package arrived with a broken screen.",
      questions: {
        damaged: {
          type: "boolean",
          instructions: "Does the customer report a damaged item?",
        },
      },
    });
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      model: "gpt-6-luna",
      input: "The package arrived with a broken screen.",
      questions: [
        {
          type: "predicate",
          name: "damaged",
          instructions: "Does the customer report a damaged item?",
        },
      ],
    });
  });

  it("fails the call as a refusal when the model declines a question", async () => {
    const body = decision();
    body.answers[1] = { type: "refusal", name: "intent" } as never;
    mockResponse(body);
    await expect(adapter.evaluate!(config, openAiParams)).rejects.toMatchObject(
      {
        code: "REFUSAL",
        retriable: false,
        details: { question: "intent" },
      },
    );
  });

  it.each([
    [
      "an answer is missing",
      (body: ReturnType<typeof decision>) => body.answers.pop(),
    ],
    [
      "a name comes twice",
      (body: ReturnType<typeof decision>) => {
        body.answers[2] = { ...body.answers[0]! };
      },
    ],
    [
      "a choice is not one of the options",
      (body: ReturnType<typeof decision>) => {
        (body.answers[1] as { choice: string }).choice = "flee";
      },
    ],
    [
      "a distribution does not add up to 1",
      (body: ReturnType<typeof decision>) => {
        (
          body.answers[1] as { probabilities: { probability: number }[] }
        ).probabilities[0]!.probability = 0.2;
      },
    ],
    [
      "a score is outside the levels",
      (body: ReturnType<typeof decision>) => {
        (body.answers[2] as { score: number }).score = 2.5;
      },
    ],
  ])("rejects a response in which %s", async (_name, corrupt) => {
    const body = decision();
    corrupt(body);
    mockResponse(body);
    await expect(adapter.evaluate!(config, openAiParams)).rejects.toMatchObject(
      { code: "SCHEMA_VALIDATION_FAILED" },
    );
  });

  it("refuses a one-option choice before sending, as the API takes 2-255", async () => {
    const fetchMock = mockResponse(decision());
    await expect(
      adapter.evaluate!(config, {
        model: "gpt-6-luna",
        state: "x",
        questions: {
          only: { type: "choice", instructions: "Pick", criteria: { a: "A" } },
        },
      }),
    ).rejects.toMatchObject({ code: "CONFIG_ERROR" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is the evaluation protocol an `openai` slot gets from llm.toml", () => {
    const { aiConfig } = parseLlmConfig(`
[covel.evaluation]
provider = "openai"
model = "gpt-6-luna"
protocol = "openai-decisions-v1"
`);
    expect(aiConfig.presets[0]).toMatchObject({
      baseUrl: "https://api.openai.com/v1",
      protocol: "openai-decisions-v1",
      tag: "evaluation",
      supportedModes: ["evaluate"],
    });
  });

  it("omits refused questions into result.refused when onRefusal is 'omit'", async () => {
    const body = decision();
    body.answers[1] = { type: "refusal", name: "intent" } as never;
    const fetchMock = mockResponse(body);

    const result = await adapter.evaluate!(config, {
      ...openAiParams,
      onRefusal: "omit",
    });

    // onRefusal is local policy and must not be sent on the wire.
    expect(
      JSON.parse(fetchMock.mock.calls[0]![1]!.body as string),
    ).not.toHaveProperty("onRefusal");
    expect("intent" in result.answers).toBe(false);
    expect(result.answers).toEqual({
      severity: {
        type: "score",
        score: 0.4,
        probabilities: { "0": 0.7, "1": 0.2, "2": 0.1 },
      },
      coherent: { type: "boolean", probability: 0.92 },
    });
    expect(result.refused).toEqual(["intent"]);
    expectTypeOf(result.answers.intent).toEqualTypeOf<
      | {
          type: "choice";
          choice: "talk" | "fight" | "other";
          probabilities?: Record<"talk" | "fight" | "other", number>;
        }
      | undefined
    >();
    expectTypeOf(result.refused).toEqualTypeOf<readonly string[] | undefined>();
  });

  it("uses null-prototype answers and string refused names for prototype and numeric keys", async () => {
    mockResponse({
      model: "gpt-6-luna",
      answers: [
        { type: "refusal", name: "constructor" },
        { type: "predicate", name: "safe", probability: 0.8 },
      ],
      usage: { input_tokens: 10, output_tokens: 0 },
    });
    const protoResult = await adapter.evaluate!(config, {
      model: "gpt-6-luna",
      state: "story",
      questions: {
        constructor: { type: "boolean" },
        safe: { type: "boolean" },
      },
      onRefusal: "omit",
    });
    expect(Object.getPrototypeOf(protoResult.answers)).toBeNull();
    expect(protoResult.answers.constructor).toBeUndefined();
    expect("constructor" in protoResult.answers).toBe(false);
    expect(protoResult.refused).toEqual(["constructor"]);

    mockResponse({
      model: "gpt-6-luna",
      answers: [
        { type: "refusal", name: "1" },
        { type: "predicate", name: "2", probability: 0.6 },
      ],
      usage: { input_tokens: 10, output_tokens: 0 },
    });
    const numericResult = await adapter.evaluate!(config, {
      model: "gpt-6-luna",
      state: "story",
      questions: {
        1: { type: "boolean" },
        2: { type: "boolean" },
      },
      onRefusal: "omit",
    });
    expect(numericResult.refused).toEqual(["1"]);
    expectTypeOf(numericResult.refused).toEqualTypeOf<
      readonly string[] | undefined
    >();
  });

  it("omits result.refused when onRefusal is 'omit' and nothing was refused", async () => {
    mockResponse(decision());
    const result = await adapter.evaluate!(config, {
      ...openAiParams,
      onRefusal: "omit",
    });
    expect(result.refused).toBeUndefined();
    expect(Object.keys(result.answers)).toEqual([
      "intent",
      "severity",
      "coherent",
    ]);
  });

  it("still throws REFUSAL under onRefusal 'omit' when every question is refused", async () => {
    mockResponse(
      decision({
        answers: [
          { type: "refusal", name: "intent" },
          { type: "refusal", name: "severity" },
          { type: "refusal", name: "coherent" },
        ],
      }),
    );
    await expect(
      adapter.evaluate!(config, { ...openAiParams, onRefusal: "omit" }),
    ).rejects.toMatchObject({
      code: "REFUSAL",
      retriable: false,
      details: { refused: ["intent", "severity", "coherent"] },
    });
  });

  it.each([
    ["null name", { type: "refusal", name: null }],
    ["empty name", { type: "refusal", name: "" }],
    ["missing name", { type: "refusal" }],
    ["unrecognized question name", { type: "refusal", name: "not_requested" }],
  ])(
    "throws REFUSAL under onRefusal 'omit' for a refusal with %s",
    async (_label, badRefusal) => {
      const body = decision();
      body.answers[1] = badRefusal as never;
      mockResponse(body);
      await expect(
        adapter.evaluate!(config, { ...openAiParams, onRefusal: "omit" }),
      ).rejects.toMatchObject({ code: "REFUSAL", retriable: false });
    },
  );

  it("forwards onRefusal through gateway.evaluate and rejects invalid onRefusal before I/O", async () => {
    const body = decision();
    body.answers[0] = { type: "refusal", name: "coherent" } as never;
    const fetchMock = mockResponse(body);
    const { gateway } = setupToml(`
[covel.evaluation]
provider = "openai"
model = "gpt-6-luna"
protocol = "openai-decisions-v1"
`);

    const omitted = await gateway.evaluate(
      { ...openAiParams, onRefusal: "omit" },
      { apiKeys: { openai: "fixture-key" } },
    );
    expect(omitted.refused).toEqual(["coherent"]);
    expect("coherent" in omitted.answers).toBe(false);
    expect(omitted.answers.intent?.choice).toBe("talk");

    fetchMock.mockClear();
    await expect(
      gateway.evaluate(
        {
          ...openAiParams,
          onRefusal: "ignore" as unknown as "fail",
        },
        { apiKeys: { openai: "fixture-key" } },
      ),
    ).rejects.toMatchObject({ code: "CONFIG_ERROR" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("evaluation automatic batching", () => {
  function makeQuestions(count: number): EvaluationQuestions {
    const out: Record<string, EvaluationQuestions[string]> = {};
    for (let i = 1; i <= count; i++) {
      out[`q${i}`] =
        i % 2 === 1
          ? {
              type: "choice",
              instructions: `Pick ${i}`,
              criteria: { yes: "Yes", no: "No" },
            }
          : { type: "boolean", instructions: `Check ${i}` };
    }
    return out;
  }

  function systemOneAnswerFor(
    requestedQuestions: Record<string, { type: string }>,
    overrides: {
      model?: string;
      id?: string;
      cost?: number;
      inputTokens?: number;
      outputTokens?: number;
    } = {},
  ) {
    const answers: Record<string, unknown> = {};
    for (const [name, q] of Object.entries(requestedQuestions)) {
      const idx = Number(name.slice(1)) || 1;
      answers[name] =
        q.type === "choice"
          ? {
              type: "choice",
              choice: "yes",
              probabilities: { yes: 0.7, no: 0.3 },
              confidence: Number((0.5 + (idx % 50) * 0.01).toFixed(2)),
            }
          : { type: "noul", noul: 0.8 };
    }
    return {
      model: overrides.model ?? "jev-1.16.0",
      id: overrides.id ?? "resp-default",
      answers,
      usage: {
        input_tokens: overrides.inputTokens ?? 10,
        output_tokens: overrides.outputTokens ?? 2,
        ...(overrides.cost !== undefined ? { cost: overrides.cost } : {}),
      },
    };
  }

  it("keeps the request byte-for-byte identical when question count is within maxQuestions", async () => {
    const bodies: string[] = [];
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_u, init) => {
        bodies.push(init!.body as string);
        return Response.json(responseBody());
      });
    vi.stubGlobal("fetch", fetchMock);

    const { gateway: unlimited } = setup();
    await unlimited.evaluate(params, { apiKeys: { typesafe: "fixture-key" } });

    const { gateway: capped } = setup("maxQuestions = 3");
    await capped.evaluate(params, { apiKeys: { typesafe: "fixture-key" } });

    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
  });

  it("does not split non-OpenAI protocols when maxQuestions is omitted", async () => {
    const many = makeQuestions(405);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_u, init) => {
        const sent = JSON.parse(init!.body as string) as {
          questions: Record<string, { type: string }>;
        };
        return Response.json(systemOneAnswerFor(sent.questions));
      });
    vi.stubGlobal("fetch", fetchMock);

    const result = await createEvaluationAdapter("typesafe-systemone-v1")
      .evaluate!(config, { model: "jev-1.16", state: "s", questions: many });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Object.keys(result.answers)).toHaveLength(405);
  });

  it("defaults openai-decisions-v1 to 400 questions per batch when maxQuestions is omitted", async () => {
    const adapter = createEvaluationAdapter("openai-decisions-v1");
    const sentCounts: number[] = [];
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_u, init) => {
        const sent = JSON.parse(init!.body as string) as {
          questions: Array<{ name: string; type: string }>;
        };
        sentCounts.push(sent.questions.length);
        return Response.json({
          model: "gpt-6-luna",
          answers: sent.questions.map((q) =>
            q.type === "choice"
              ? {
                  type: "choice",
                  name: q.name,
                  choice: "yes",
                  confidence: 0.8,
                  probabilities: [
                    { value: "yes", probability: 0.8 },
                    { value: "no", probability: 0.2 },
                  ],
                }
              : { type: "predicate", name: q.name, probability: 0.9 },
          ),
          usage: {
            input_tokens: sent.questions.length * 10,
            output_tokens: 1,
            input_tokens_details: { cached_tokens: 5, cache_write_tokens: 2 },
          },
        });
      });
    vi.stubGlobal("fetch", fetchMock);

    // Exactly 400 stays in one request.
    await adapter.evaluate!(config, {
      model: "gpt-6-luna",
      state: "s",
      questions: makeQuestions(400),
    });
    expect(sentCounts).toEqual([400]);

    sentCounts.length = 0;
    const result = await adapter.evaluate!(config, {
      model: "gpt-6-luna",
      state: "s",
      questions: makeQuestions(401),
    });
    expect(sentCounts).toEqual([400, 1]);
    expect(Object.keys(result.answers)).toHaveLength(401);
    expect(result.usage).toEqual({
      inputTokens: 4010,
      outputTokens: 2,
      cachedInputTokens: 10,
      cacheWriteInputTokens: 4,
    });
  });

  it("splits in order, runs batches in parallel, validates each batch, and merges answers, usage, confidence, and first-batch metadata", async () => {
    const { gateway } = setup("maxQuestions = 2");
    const sentOrder: string[][] = [];
    const release: Array<() => void> = [];
    let arrived = 0;

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_u, init) => {
        const sent = JSON.parse(init!.body as string) as {
          questions: Record<string, { type: string }>;
        };
        const keys = Object.keys(sent.questions);
        const batchIndex = sentOrder.length;
        sentOrder.push(keys);
        arrived += 1;

        // Hold every batch until all 3 have started to prove parallel dispatch.
        await new Promise<void>((resolve) => {
          release.push(resolve);
          if (arrived === 3) {
            // Resolve out of order (batch 2, batch 0, batch 1) to prove ordering
            // and first-batch metadata do not depend on completion order.
            release[2]!();
            release[0]!();
            release[1]!();
          }
        });

        return Response.json(
          systemOneAnswerFor(sent.questions, {
            model: `jev-batch-${batchIndex}`,
            id: `resp-${batchIndex}`,
            cost: (batchIndex + 1) * 0.01,
            inputTokens: (batchIndex + 1) * 100,
            outputTokens: batchIndex + 1,
          }),
        );
      });
    vi.stubGlobal("fetch", fetchMock);

    const result = await gateway.evaluate(
      { state: "story", questions: makeQuestions(5) },
      { apiKeys: { typesafe: "fixture-key" } },
    );

    expect(sentOrder).toEqual([["q1", "q2"], ["q3", "q4"], ["q5"]]);
    expect(Object.keys(result.answers)).toEqual(["q1", "q2", "q3", "q4", "q5"]);
    expect(result.model).toBe("jev-batch-0");
    expect(result.usage).toEqual({ inputTokens: 600, outputTokens: 6 });
    expect(result.providerMetadata).toEqual({
      typesafe: {
        confidence: { q1: 0.51, q3: 0.53, q5: 0.55 },
        probabilityDecimals: 2,
        scoreDecimals: 2,
        id: "resp-0",
        cost: 0.01,
      },
    });
  });

  it("validates every batch independently and rejects invalid answers in a later batch", async () => {
    const { gateway } = setup("maxQuestions = 2");
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_u, init) => {
        const sent = JSON.parse(init!.body as string) as {
          questions: Record<string, { type: string }>;
        };
        const body = systemOneAnswerFor(sent.questions);
        if ("q3" in body.answers) {
          (body.answers.q3 as { choice: string }).choice = "invalid-option";
        }
        return Response.json(body);
      });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      gateway.evaluate(
        { state: "story", questions: makeQuestions(4) },
        { apiKeys: { typesafe: "fixture-key" } },
      ),
    ).rejects.toMatchObject({ code: "SCHEMA_VALIDATION_FAILED" });
  });

  it("shares one child retry budget across parallel batches so splitting never multiplies retries", async () => {
    vi.useFakeTimers();
    const { gateway } = setup("maxQuestions = 1");

    // 3 batches with maxAttempts=2 allow 2 + (3 - 1) = 4 attempts total (3 initial + 1 retry).
    // If all 3 fail with 503, at most 4 requests are sent (never 6), and parentBudget charges 2.
    const parentBudget = createLlmRequestBudget({ maxAttempts: 2 });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(
        async () =>
          new Response(null, { status: 503, headers: { "retry-after": "1" } }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const failed = gateway.evaluate(
      { state: "story", questions: makeQuestions(3) },
      { apiKeys: { typesafe: "fixture-key" }, requestBudget: parentBudget },
    );
    const caught = failed.catch((err: unknown) => err);
    await vi.runAllTimersAsync();
    await expect(caught).resolves.toMatchObject({
      code: "REQUEST_BUDGET_EXCEEDED",
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(parentBudget.attempts).toBe(2);

    // Primary failure (retry disabled) charges 1 attempt, leaving 1 attempt for a 2-batch fallback.
    vi.useRealTimers();
    vi.stubEnv("COVEL_LLM_RETRY_DISABLED", "1");
    const { gateway: withBackup } = setup(`maxQuestions = 1
fallback = "backup"
[covel.backup]
provider = "other"
model = "backup-model"
baseUrl = "https://other.example/v1"
protocol = "typesafe-systemone-v1"
maxQuestions = 2`);
    const fallbackBudget = createLlmRequestBudget({ maxAttempts: 2 });
    const backupFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async (url, init) => {
        const sent = JSON.parse(init!.body as string) as {
          questions: Record<string, { type: string }>;
        };
        if (String(url).startsWith("https://api.typesafe.ai")) {
          return new Response(null, { status: 529 });
        }
        return Response.json(
          systemOneAnswerFor(sent.questions, { model: "backup-model" }),
        );
      });
    vi.stubGlobal("fetch", backupFetch);

    const recovered = await withBackup.evaluate(
      { state: "story", questions: makeQuestions(3) },
      {
        apiKeys: { typesafe: "fixture-key", other: "other-key" },
        requestBudget: fallbackBudget,
      },
    );
    expect(recovered.provider).toBe("other");
    expect(Object.keys(recovered.answers)).toEqual(["q1", "q2", "q3"]);
    expect(fallbackBudget.attempts).toBe(2);
  });

  it("merges confidence from namespaces introduced only in later batches while keeping first-batch fields", async () => {
    const { gateway } = setupToml(`
[covel.evaluation]
provider = "vercel"
model = "typesafe-ai/jev"
baseUrl = "https://ai-gateway.vercel.sh/v1"
protocol = "vercel-evaluation-v4"
maxQuestions = 1
`);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_u, init) => {
        const sent = JSON.parse(init!.body as string) as {
          questions: Record<string, { type: string }>;
        };
        if ("q1" in sent.questions) {
          return Response.json({
            answers: { q1: { type: "boolean", probability: 0.4 } },
            rounding: { probabilityDecimals: 2 },
            usage: { inputTokens: 10, outputTokens: 0 },
          });
        }
        return Response.json({
          answers: { q2: { type: "boolean", probability: 0.9 } },
          rounding: { probabilityDecimals: 4 },
          usage: { inputTokens: 12, outputTokens: 0 },
          providerMetadata: {
            custom: { confidence: { q2: 0.2 }, extra: "drop-me" },
          },
        });
      });
    vi.stubGlobal("fetch", fetchMock);

    const result = await gateway.evaluate(
      {
        state: "story",
        questions: { q1: { type: "boolean" }, q2: { type: "boolean" } },
      },
      { apiKeys: { vercel: "fixture-key" } },
    );

    expect(Object.getPrototypeOf(result.answers)).toBeNull();
    expect(result.providerMetadata).toEqual({
      vercel: { rounding: { probabilityDecimals: 2 }, warnings: undefined },
      custom: { confidence: { q2: 0.2 } },
    });
  });

  it("supports more than 8 parallel batches through gateway.evaluate without hitting the default attempt limit", async () => {
    const { gateway } = setup("maxQuestions = 1");
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_u, init) => {
        const sent = JSON.parse(init!.body as string) as {
          questions: Record<string, { type: string }>;
        };
        return Response.json(systemOneAnswerFor(sent.questions));
      });
    vi.stubGlobal("fetch", fetchMock);

    const result = await gateway.evaluate(
      { state: "story", questions: makeQuestions(10) },
      { apiKeys: { typesafe: "fixture-key" } },
    );

    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(Object.keys(result.answers)).toHaveLength(10);
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
  });

  it("cancels sibling batches on failure and uses each fallback model's own maxQuestions", async () => {
    vi.stubEnv("COVEL_LLM_RETRY_DISABLED", "1");
    const { gateway } = setup(`maxQuestions = 2
fallback = "backup"
[covel.backup]
provider = "other"
model = "backup-model"
baseUrl = "https://other.example/v1"
protocol = "typesafe-systemone-v1"
maxQuestions = 4`);

    let siblingSignal: AbortSignal | null | undefined;
    const backupBatchSizes: number[] = [];
    let primaryCall = 0;

    const fetchMock = vi.fn<typeof fetch>().mockImplementation((url, init) => {
      const sent = JSON.parse(init!.body as string) as {
        questions: Record<string, { type: string }>;
      };
      if (String(url).startsWith("https://api.typesafe.ai")) {
        const idx = primaryCall++;
        if (idx === 0) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ error: { message: "primary overloaded" } }),
              { status: 529 },
            ),
          );
        }
        siblingSignal = init?.signal;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          );
        });
      }
      backupBatchSizes.push(Object.keys(sent.questions).length);
      return Promise.resolve(
        Response.json(
          systemOneAnswerFor(sent.questions, { model: "backup-model" }),
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await gateway.evaluate(
      { state: "story", questions: makeQuestions(4) },
      { apiKeys: { typesafe: "fixture-key", other: "other-key" } },
    );

    expect(siblingSignal?.aborted).toBe(true);
    expect(backupBatchSizes).toEqual([4]);
    expect(result.provider).toBe("other");
    expect(result.model).toBe("backup-model");
    expect(Object.keys(result.answers)).toEqual(["q1", "q2", "q3", "q4"]);
  });

  it("retries a transient batch error while keeping caller cancellation working without fallback", async () => {
    vi.useFakeTimers();
    const { gateway } = setup(`maxQuestions = 2
fallback = "backup"
[covel.backup]
provider = "other"
model = "backup-model"
baseUrl = "https://other.example/v1"
protocol = "typesafe-systemone-v1"`);

    let q3Attempts = 0;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_u, init) => {
        const sent = JSON.parse(init!.body as string) as {
          questions: Record<string, { type: string }>;
        };
        if ("q3" in sent.questions && q3Attempts++ === 0) {
          return new Response(null, {
            status: 529,
            headers: { "retry-after": "1" },
          });
        }
        return Response.json(systemOneAnswerFor(sent.questions));
      });
    vi.stubGlobal("fetch", fetchMock);

    const pending = gateway.evaluate(
      { state: "story", questions: makeQuestions(4) },
      { apiKeys: { typesafe: "fixture-key" } },
    );
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(Object.keys(result.answers)).toEqual(["q1", "q2", "q3", "q4"]);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Caller abort cancels every in-flight batch and does not fall back.
    vi.useRealTimers();
    const controller = new AbortController();
    const batchSignals: Array<AbortSignal | null | undefined> = [];
    fetchMock.mockReset();
    fetchMock.mockImplementation((_u, init) => {
      batchSignals.push(init?.signal);
      if (batchSignals.length === 2)
        controller.abort(new Error("user stopped"));
      return new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason);
          return;
        }
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason),
          { once: true },
        );
      });
    });

    await expect(
      gateway.evaluate(
        { state: "story", questions: makeQuestions(4) },
        { apiKeys: { typesafe: "fixture-key" }, signal: controller.signal },
      ),
    ).rejects.toThrow(/user stopped/);
    expect(batchSignals).toHaveLength(2);
    expect(batchSignals.every((signal) => signal?.aborted)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("handles onRefusal 'omit' across batches: succeeds when one batch is all refused and another answers, fails when all batches are refused", async () => {
    const { gateway } = setupToml(`
[covel.evaluation]
provider = "openai"
model = "gpt-6-luna"
protocol = "openai-decisions-v1"
maxQuestions = 2
`);

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_u, init) => {
        const sent = JSON.parse(init!.body as string) as {
          questions: Array<{ name: string }>;
        };
        const allBatch1 = sent.questions.every(
          (q) => q.name === "q1" || q.name === "q2",
        );
        return Response.json({
          model: "gpt-6-luna",
          answers: sent.questions.map((q) =>
            allBatch1
              ? { type: "refusal", name: q.name }
              : { type: "predicate", name: q.name, probability: 0.75 },
          ),
          usage: { input_tokens: 10, output_tokens: 0 },
        });
      });
    vi.stubGlobal("fetch", fetchMock);

    const partial = await gateway.evaluate(
      {
        state: "story",
        questions: {
          q1: { type: "boolean" },
          q2: { type: "boolean" },
          q3: { type: "boolean" },
          q4: { type: "boolean" },
        },
        onRefusal: "omit",
      },
      { apiKeys: { openai: "fixture-key" } },
    );
    expect(partial.refused).toEqual(["q1", "q2"]);
    expect(Object.keys(partial.answers)).toEqual(["q3", "q4"]);
    expect(partial.usage).toEqual({ inputTokens: 20, outputTokens: 0 });

    // When every batch refuses every question, the merged call still throws REFUSAL.
    fetchMock.mockImplementation(async (_u, init) => {
      const sent = JSON.parse(init!.body as string) as {
        questions: Array<{ name: string }>;
      };
      return Response.json({
        model: "gpt-6-luna",
        answers: sent.questions.map((q) => ({ type: "refusal", name: q.name })),
        usage: { input_tokens: 10, output_tokens: 0 },
      });
    });
    await expect(
      gateway.evaluate(
        {
          state: "story",
          questions: {
            q1: { type: "boolean" },
            q2: { type: "boolean" },
            q3: { type: "boolean" },
            q4: { type: "boolean" },
          },
          onRefusal: "omit",
        },
        { apiKeys: { openai: "fixture-key" } },
      ),
    ).rejects.toMatchObject({
      code: "REFUSAL",
      retriable: false,
      details: { refused: ["q1", "q2", "q3", "q4"] },
    });
  });
});

describe("evaluation HTTP error diagnostics", () => {
  it("preserves JSON error messages, codes, and bounded previews like text adapters", async () => {
    vi.stubEnv("COVEL_LLM_RETRY_DISABLED", "1");
    const adapter = createEvaluationAdapter("typesafe-systemone-v1");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              message: "questions count 24 exceeds max 16",
              code: "invalid_request_error",
              type: "invalid_request",
            },
          }),
          { status: 400 },
        ),
      ),
    );
    await expect(adapter.evaluate!(config, params)).rejects.toMatchObject({
      code: "PROVIDER_ERROR",
      statusCode: 400,
      retriable: false,
      message: expect.stringContaining("questions count 24 exceeds max 16"),
      details: {
        providerCode: "invalid_request_error",
        providerType: "invalid_request",
      },
    });

    // FastAPI / TypeSafe style `detail` field is preserved too.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ detail: "batch size exceeded" }), {
          status: 422,
        }),
      ),
    );
    await expect(adapter.evaluate!(config, params)).rejects.toMatchObject({
      code: "PROVIDER_ERROR",
      statusCode: 422,
      message: expect.stringContaining("batch size exceeded"),
    });

    // Oversized error bodies are bounded to ERROR_PREVIEW_MAX_CHARS.
    const longReason = "e".repeat(ERROR_PREVIEW_MAX_CHARS) + "TAIL_TRUNCATED";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(longReason, { status: 400 })),
    );
    const err = await adapter.evaluate!(config, params).catch(
      (caught: unknown) => caught,
    );
    expect(err).toMatchObject({
      statusCode: 400,
      message: `[typesafe-systemone-v1] HTTP 400 — ${"e".repeat(ERROR_PREVIEW_MAX_CHARS)}`,
    });
  });

  it("classifies 429 quota failures as non-retriable provider errors that still trigger gateway fallback", async () => {
    vi.stubEnv("COVEL_LLM_RETRY_DISABLED", "1");
    const { gateway } = setup(`fallback = "backup"
[covel.backup]
provider = "other"
model = "backup-model"
baseUrl = "https://other.example/v1"
protocol = "typesafe-systemone-v1"`);

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: "insufficient_quota",
              type: "insufficient_quota",
              message: "You exceeded your current quota",
            },
          }),
          { status: 429 },
        ),
      )
      .mockResolvedValueOnce(Response.json(responseBody()));
    vi.stubGlobal("fetch", fetchMock);

    const result = await gateway.evaluate(params, {
      apiKeys: { typesafe: "fixture-key", other: "other-key" },
    });
    expect(result.provider).toBe("other");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the HTTP status and avoids fallback when reading a 400 error body fails or exceeds size ceiling", async () => {
    vi.stubEnv("COVEL_LLM_RETRY_DISABLED", "1");
    const { gateway } = setup(`fallback = "backup"
[covel.backup]
provider = "other"
model = "backup-model"
baseUrl = "https://other.example/v1"
protocol = "typesafe-systemone-v1"`);

    const brokenBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("socket dropped mid-body"));
      },
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(brokenBody, { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      gateway.evaluate(params, {
        apiKeys: { typesafe: "fixture-key", other: "other-key" },
      }),
    ).rejects.toMatchObject({
      code: "PROVIDER_ERROR",
      statusCode: 400,
      retriable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const oversized = new Response("x", {
      status: 400,
      headers: { "content-length": String(MAX_JSON_RESPONSE_BYTES + 1) },
    });
    fetchMock.mockResolvedValueOnce(oversized);
    await expect(
      gateway.evaluate(params, {
        apiKeys: { typesafe: "fixture-key", other: "other-key" },
      }),
    ).rejects.toMatchObject({
      code: "PROVIDER_ERROR",
      statusCode: 400,
      retriable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reports the caller's abort while an error body is still being read", async () => {
    vi.stubEnv("COVEL_LLM_RETRY_DISABLED", "1");
    const adapter = createEvaluationAdapter("typesafe-systemone-v1");
    const hangingResponse = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start() {
            // Never closes unless cancelled.
          },
        }),
        { status: 400 },
      );

    const caller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => {
        queueMicrotask(() => caller.abort(new Error("caller aborted body")));
        return hangingResponse();
      }),
    );
    await expect(
      adapter.evaluate!({ ...config, signal: caller.signal }, params),
    ).rejects.toThrow(/caller aborted body/);
  });
});
