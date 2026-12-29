import { z } from "zod";
import { defineContract, type Json } from "#kernel";

const json = z.json() as z.ZodType<Json, Json>;
const nonEmpty = z.string().trim().min(1);
const safeProp = (k: string) => !(k in {}) && k !== "prototype";
const safeKey = nonEmpty.max(64).refine(safeProp, "unsafe key");
const isSafeMap = (v: unknown) => Boolean(v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0 && Object.keys(v).every(safeProp));

export const decisionQuestionSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("choice"), instructions: nonEmpty, criteria: z.custom<Record<string, string>>(isSafeMap, "invalid map").pipe(z.record(safeKey, nonEmpty)) }),
  z.strictObject({ type: z.literal("score"), instructions: nonEmpty, criteria: z.array(nonEmpty).min(2) }),
  z.strictObject({ type: z.literal("boolean"), instructions: nonEmpty, criteria: z.strictObject({ true: nonEmpty.optional(), false: nonEmpty.optional() }).optional() }),
]);
export type DecisionQuestion = z.infer<typeof decisionQuestionSchema>;

export const decisionAnswerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("choice"), choice: z.string(), probabilities: z.record(z.string(), z.number()).optional() }),
  z.object({ type: z.literal("score"), score: z.number(), probabilities: z.record(z.string(), z.number()).optional() }),
  z.object({ type: z.literal("boolean"), probability: z.number().min(0).max(1) }),
  z.object({ type: z.literal("refusal") }),
]);
export type DecisionAnswer = z.infer<typeof decisionAnswerSchema>;

export const decision = defineContract("decision@1", {
  methods: {
    decide: {
      description: "Decide typed choice, score, or boolean questions against shared state.",
      input: z.object({
        purpose: nonEmpty.default("decision"),
        state: z.union([z.string().min(1), z.record(z.string(), json)]),
        questions: z.custom<Record<string, z.input<typeof decisionQuestionSchema>>>(isSafeMap, "invalid map").pipe(z.record(safeKey, decisionQuestionSchema)),
      }),
      output: z.object({
        model: z.string(),
        answers: z.record(z.string(), decisionAnswerSchema),
        usage: z.object({ input: z.number(), cached: z.number(), output: z.number(), reported: z.boolean().optional() }),
      }),
      effect: "write",
    },
  },
});
