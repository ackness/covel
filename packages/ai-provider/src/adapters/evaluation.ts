import { z } from "zod";
import {
  assertLlmRequestBudget,
  trimTrailingSlashes,
  type EvaluationAnswer,
  type EvaluationParams,
  type EvaluationQuestions,
  type EvaluationResult,
  type LLMRequestBudget,
} from "@covel/shared";
import type { ModelProviderAdapter } from "./adapter.js";
import type { ProviderConfig, ModelRequestContext } from "../types.js";
import { AiProviderError } from "../errors.js";
import { postJson } from "./http/request.js";
import {
  assertSuccess,
  parseJson,
  ProviderResponseTooLargeError,
  readResponseJson,
} from "./http/response.js";
import { normalizeTokenUsage, sumTokenCounts } from "./usage.js";
import {
  createEvaluationRefusalError,
  parseEvaluationResponse,
} from "./evaluation-response.js";

const value = z.union([
  z.string(),
  z.null(),
  z.array(z.json()),
  z.record(z.string(), z.json()),
]);
const requestSchema = z.object({
  model: z.string().min(1),
  state: value,
  onRefusal: z.enum(["fail", "omit"]).optional(),
  questions: z
    .record(
      z.string().min(1),
      z.discriminatedUnion("type", [
        z.object({
          type: z.literal("boolean"),
          instructions: value.optional(),
          criteria: z
            .object({ true: value.optional(), false: value.optional() })
            .optional(),
        }),
        z.object({
          type: z.literal("choice"),
          instructions: value.optional(),
          criteria: z
            .record(z.string().min(1), value)
            .refine(
              (criteria) =>
                Object.keys(criteria).length >= 1 &&
                Object.keys(criteria).length <= 255,
            ),
        }),
        z.object({
          type: z.literal("score"),
          instructions: value.optional(),
          criteria: z.array(value).min(2).max(10),
        }),
      ]),
    )
    .refine((questions) => Object.keys(questions).length > 0),
});

export type EvaluationProtocol =
  | "typesafe-systemone-v1"
  | "openrouter-decisions-v1"
  | "vercel-evaluation-v4"
  | "openai-decisions-v1";

type EvaluationRequest = z.infer<typeof requestSchema>;
type BatchEvaluationResult = EvaluationResult<
  EvaluationQuestions,
  "fail" | "omit"
>;

/** Protocol-level default question cap when the slot sets no `maxQuestions`. */
const PROTOCOL_DEFAULT_MAX_QUESTIONS: Partial<
  Record<EvaluationProtocol, number>
> = {
  "openai-decisions-v1": 400,
};

/** The Decisions API takes text; state and rubrics that are JSON go as JSON. */
function decisionText(input: z.infer<typeof value>): string {
  return typeof input === "string" ? input : JSON.stringify(input);
}

/**
 * OpenAI Decisions (`POST /v1/decisions`): questions are a list that carries
 * each name, a boolean is a `predicate`, choices and score levels are lists.
 */
function openAiDecisionsBody(
  model: string,
  state: EvaluationRequest["state"],
  questions: EvaluationRequest["questions"],
) {
  return {
    model,
    input: decisionText(state),
    questions: Object.entries(questions).map(([name, question]) => {
      const instructions = decisionText(question.instructions ?? "");
      if (question.type === "boolean") {
        // A predicate has one text field, so the two rubrics join it.
        const rubric = (["true", "false"] as const).flatMap((side) =>
          question.criteria?.[side] == null
            ? []
            : [
                `Criteria for ${side}:\n${decisionText(question.criteria[side])}`,
              ],
        );
        return {
          type: "predicate",
          name,
          instructions: [instructions, ...rubric]
            .filter((part) => part !== "")
            .join("\n\n"),
        };
      }
      if (question.type === "choice")
        return {
          type: "choice",
          name,
          instructions,
          choices: Object.entries(question.criteria).map(
            ([choice, description]) => ({
              value: choice,
              ...(description == null
                ? {}
                : { description: decisionText(description) }),
            }),
          ),
        };
      return {
        type: "score",
        name,
        instructions,
        // A level has no name of its own here; its index identifies it.
        levels: question.criteria.map((description, index) => ({
          label: String(index),
          ...(description == null
            ? {}
            : { description: decisionText(description) }),
        })),
      };
    }),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mergeProviderMetadata(
  batchResults: readonly BatchEvaluationResult[],
): Record<string, unknown> | undefined {
  const first = batchResults[0]?.providerMetadata;
  const merged: Record<string, unknown> = first ? { ...first } : {};
  const confidences = new Map<string, Record<string, number>>();
  for (const batch of batchResults) {
    if (!batch.providerMetadata) continue;
    for (const [namespace, entry] of Object.entries(batch.providerMetadata)) {
      if (!isPlainRecord(entry) || !isPlainRecord(entry.confidence)) continue;
      const map =
        confidences.get(namespace) ??
        (Object.create(null) as Record<string, number>);
      confidences.set(namespace, map);
      for (const [question, score] of Object.entries(entry.confidence)) {
        if (typeof score === "number") map[question] = score;
      }
    }
  }
  for (const [namespace, confidence] of confidences) {
    const base =
      Object.hasOwn(merged, namespace) && isPlainRecord(merged[namespace])
        ? merged[namespace]
        : {};
    merged[namespace] = { ...base, confidence };
  }
  return Object.keys(merged).length > 0 || first ? merged : undefined;
}

function mergeBatchResults(
  batchResults: readonly BatchEvaluationResult[],
  provider: string,
  requestedModel: string,
): BatchEvaluationResult {
  const first = batchResults[0]!;
  const answers: Record<string, EvaluationAnswer> = Object.create(null);
  for (const batch of batchResults) {
    for (const [id, answer] of Object.entries(batch.answers)) {
      if (answer !== undefined) answers[id] = answer;
    }
  }
  const refused = batchResults.flatMap((batch) => batch.refused ?? []);
  if (Object.keys(answers).length === 0 && refused.length > 0) {
    throw createEvaluationRefusalError(provider, requestedModel, { refused });
  }
  const hasCached = batchResults.some(
    (batch) => batch.usage.cachedInputTokens !== undefined,
  );
  const hasCacheWrite = batchResults.some(
    (batch) => batch.usage.cacheWriteInputTokens !== undefined,
  );
  const usage = normalizeTokenUsage({
    inputTokens: sumTokenCounts(
      ...batchResults.map((batch) => batch.usage.inputTokens),
    ),
    outputTokens: sumTokenCounts(
      ...batchResults.map((batch) => batch.usage.outputTokens),
    ),
    ...(hasCached
      ? {
          cachedInputTokens: sumTokenCounts(
            ...batchResults.map((batch) => batch.usage.cachedInputTokens ?? 0),
          ),
        }
      : {}),
    ...(hasCacheWrite
      ? {
          cacheWriteInputTokens: sumTokenCounts(
            ...batchResults.map(
              (batch) => batch.usage.cacheWriteInputTokens ?? 0,
            ),
          ),
        }
      : {}),
  });
  const providerMetadata = mergeProviderMetadata(batchResults);
  return {
    model: first.model,
    answers,
    ...(refused.length > 0 ? { refused } : {}),
    usage,
    ...(providerMetadata !== undefined ? { providerMetadata } : {}),
  };
}

/** Wire selection depends on configuration, never on provider or model IDs. */
export function createEvaluationAdapter(
  protocol: EvaluationProtocol,
): ModelProviderAdapter {
  async function evaluate<
    const Q extends EvaluationQuestions,
    const R extends "fail" | "omit" = "fail",
  >(
    config: ProviderConfig,
    params: EvaluationParams<Q, R>,
    context?: ModelRequestContext,
  ): Promise<EvaluationResult<Q, R>> {
    const provider =
      context?.preset?.provider ?? context?.profile.provider ?? protocol;
    const parsed = requestSchema.safeParse(params);
    if (!parsed.success) {
      throw new AiProviderError({
        code: "CONFIG_ERROR",
        message:
          "Invalid evaluation request: require JSON state, nonempty questions, 1-255 choice options, and 2-10 score levels.",
        provider,
        model: params.model,
        retriable: false,
      });
    }
    const request = parsed.data;
    const vercel = protocol === "vercel-evaluation-v4";
    const openai = protocol === "openai-decisions-v1";
    if (
      openai &&
      Object.values(request.questions).some(
        (question) =>
          question.type === "choice" &&
          Object.keys(question.criteria).length < 2,
      )
    ) {
      throw new AiProviderError({
        code: "CONFIG_ERROR",
        message: "OpenAI Decisions requires 2-255 options for a choice.",
        provider,
        model: params.model,
        retriable: false,
      });
    }
    const configuredMax = context?.preset?.maxQuestions;
    if (
      configuredMax !== undefined &&
      (!Number.isSafeInteger(configuredMax) || configuredMax < 1)
    ) {
      throw new AiProviderError({
        code: "CONFIG_ERROR",
        message: "Invalid evaluation maxQuestions: must be a positive integer.",
        provider,
        model: params.model,
        retriable: false,
      });
    }
    const maxQuestions =
      configuredMax ?? PROTOCOL_DEFAULT_MAX_QUESTIONS[protocol];

    let baseUrl = config.baseUrl;
    let path: string | { append: string } = "/v1/systemone";
    if (openai) {
      // The base is the chat base (`…/v1`) or the endpoint itself.
      path = "/decisions";
      if (baseUrl) {
        const url = new URL(baseUrl);
        url.pathname = trimTrailingSlashes(url.pathname).replace(
          /\/decisions$/,
          "",
        );
        baseUrl = url.toString();
      }
    } else if (baseUrl && protocol === "typesafe-systemone-v1") {
      // A base that already includes the endpoint stays idempotent — without
      // this strip, buildProviderUrl would append `/v1/systemone` again.
      const url = new URL(baseUrl);
      url.pathname = trimTrailingSlashes(url.pathname).replace(
        /\/(?:v1\/)?systemone$/,
        "",
      );
      baseUrl = url.toString();
    } else if (baseUrl) {
      const url = new URL(baseUrl);
      const evalPath = vercel
        ? "/v4/ai/evaluation-model"
        : "/api/alpha/decisions";
      // Accept the shared chat base or the evaluation API base, preserving
      // proxy prefixes. Strip the eval endpoint itself first so a base that
      // already points at it does not get the path appended twice.
      let pathname = trimTrailingSlashes(url.pathname);
      if (pathname.endsWith(evalPath)) {
        pathname = pathname.slice(0, -evalPath.length);
      }
      url.pathname = pathname.replace(
        vercel ? /\/(?:v1|v4\/ai)$/ : /\/api(?:\/(?:v1|alpha))?$/,
        "",
      );
      baseUrl = url.toString();
      path = { append: evalPath };
    }

    async function evaluateBatch(
      batchConfig: ProviderConfig,
      batchQuestions: EvaluationRequest["questions"],
      allowAllRefused: boolean,
    ): Promise<BatchEvaluationResult> {
      const body = openai
        ? openAiDecisionsBody(request.model, request.state, batchQuestions)
        : {
            ...(!vercel ? { model: request.model } : {}),
            state: request.state,
            questions: Object.fromEntries(
              Object.entries(batchQuestions).map(([id, question]) => [
                id,
                !vercel && question.type === "boolean"
                  ? { ...question, type: "noul" }
                  : question,
              ]),
            ),
          };
      const response = await postJson(
        { ...batchConfig, baseUrl },
        path,
        body,
        undefined,
        vercel
          ? {
              "ai-gateway-protocol-version": "0.0.1",
              "ai-gateway-auth-method": "api-key",
              "ai-evaluation-model-specification-version": "4",
              "ai-model-id": request.model,
            }
          : undefined,
      );
      if (!response.ok) {
        let payload: Record<string, unknown> = {};
        try {
          payload = await parseJson(response);
        } catch {
          // An unreadable body must not hide the HTTP status.
          batchConfig.signal?.throwIfAborted();
        }
        assertSuccess(response, payload, provider);
      }
      let raw: unknown;
      try {
        raw = await readResponseJson(response);
      } catch (cause) {
        batchConfig.signal?.throwIfAborted();
        if (cause instanceof ProviderResponseTooLargeError) throw cause;
        throw new AiProviderError({
          code: "SCHEMA_VALIDATION_FAILED",
          message: `${protocol} returned invalid JSON.`,
          provider,
          model: params.model,
          retriable: false,
          cause,
        });
      }
      const result = parseEvaluationResponse(
        raw,
        batchQuestions,
        provider,
        params.model,
        protocol,
        { onRefusal: request.onRefusal, allowAllRefused },
      );
      return {
        ...result,
        usage: normalizeTokenUsage(result.usage),
      };
    }

    const questionEntries = Object.entries(request.questions);
    if (maxQuestions === undefined || questionEntries.length <= maxQuestions) {
      const single = await evaluateBatch(config, request.questions, false);
      return single as EvaluationResult<Q, R>;
    }

    config.signal?.throwIfAborted();
    const batches: EvaluationRequest["questions"][] = [];
    for (let i = 0; i < questionEntries.length; i += maxQuestions) {
      batches.push(
        Object.fromEntries(questionEntries.slice(i, i + maxQuestions)),
      );
    }

    // All parallel batches share one child budget: extra initial slices do not
    // spend retry quota, while total retries across all slices stay bounded by
    // the parent's remaining attempts and deadline.
    const parentBudget = config.requestBudget;
    const extraBatches = batches.length - 1;
    let sharedBudget: LLMRequestBudget | undefined;
    if (parentBudget) {
      assertLlmRequestBudget(parentBudget, {
        signal: config.signal,
        requireAttempt: true,
      });
      sharedBudget = {
        ...parentBudget,
        maxAttempts: parentBudget.maxAttempts + extraBatches,
      };
    }

    const batchController = new AbortController();
    const batchSignal = config.signal
      ? AbortSignal.any([config.signal, batchController.signal])
      : batchController.signal;
    const sharedBatchConfig: ProviderConfig = {
      ...config,
      signal: batchSignal,
      ...(sharedBudget ? { requestBudget: sharedBudget } : {}),
    };
    let batchResults: BatchEvaluationResult[];
    try {
      batchResults = await Promise.all(
        batches.map((batchQuestions) =>
          evaluateBatch(
            sharedBatchConfig,
            batchQuestions,
            request.onRefusal === "omit",
          ),
        ),
      );
    } catch (error) {
      batchController.abort(error);
      if (config.signal?.aborted) throw config.signal.reason;
      throw error;
    } finally {
      if (parentBudget && sharedBudget) {
        parentBudget.attempts = Math.max(
          parentBudget.attempts + 1,
          sharedBudget.attempts - extraBatches,
        );
      }
    }

    return mergeBatchResults(
      batchResults,
      provider,
      params.model,
    ) as EvaluationResult<Q, R>;
  }

  const unsupported = (): never => {
    throw new AiProviderError({
      code: "CONFIG_ERROR",
      message: `${protocol} models support evaluate() only.`,
      provider: protocol,
      retriable: false,
    });
  };
  return {
    evaluate,
    generateText: async () => unsupported(),
    generateObject: async () => unsupported(),
    embed: async () => unsupported(),
    async *streamText() {
      unsupported();
    },
  };
}
