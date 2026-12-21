import { z } from "zod";
import { worldTimeSchema } from "../schema.js";
import {
  makeProposal,
  ToolError,
  withPendingProposals,
} from "@covel/plugin-handlers-utils";

import { advanceTime, describeTime, summarizeTime } from "../clock.js";

export default function ({ tool }) {
  return tool({
    name: "advance-world-time",
    description:
      "Settle this narrative turn's world time. For a stated destination, submit target and let the tool calculate the elapsed duration. Otherwise submit amount (pass 0 when no time or phase passed; omitting amount advances by evolution.defaultStep) and unit. For random mode submit only reason. All writes commit with the story.",
    parameters: z
      .object({
        target: z
          .union([
            z
              .object({
                year: z.number().int().min(-1_000_000).max(1_000_000),
                month: z.number().int().min(1),
                day: z.number().int().min(1),
                hour: z.number().int().min(0),
                minute: z.number().int().min(0),
              })
              .strict(),
            z
              .object({
                cycle: z.number().int().min(-1_000_000).max(1_000_000),
                phase: z.number().int().min(0),
              })
              .strict(),
          ])
          .optional()
          .describe(
            "Exact destination in the world's calendar (year/month/day/hour/minute), or phase clock (cycle/phase, zero-based). Copy unchanged date fields from currentTime. Omit amount, unit and direction.",
          ),
        amount: z
          .number()
          .int()
          .min(0)
          .max(1_000_000)
          .optional()
          .describe(
            "Non-negative duration to advance in the given unit. Pass 0 when no time or phase passed; omitting amount uses evolution.defaultStep instead of 0. Omit with target or in random mode.",
          ),
        unit: z
          .enum(["minute", "hour", "day", "phase", "cycle"])
          .optional()
          .describe("One of the units in currentTime.value.units."),
        direction: z.enum(["forward", "backward"]).optional(),
        reason: z
          .string()
          .min(1)
          .max(1000)
          .describe("One short sentence: what took this time."),
      })
      .strict(),
    execute: async (request, context) => {
      const slot = context.inputSlots?.currentTime;
      const narrative = context.inputSlots?.narrative;
      if (
        !slot ||
        !("value" in slot) ||
        !narrative ||
        !("value" in narrative) ||
        typeof narrative.value !== "string" ||
        !narrative.value.trim()
      ) {
        throw new ToolError(
          "unavailable",
          "World time requires currentTime and a successful same-turn narrative input",
        );
      }
      const base = slot.value;
      const definition = worldTimeSchema.parse(base.definition);
      if (!Number.isSafeInteger(base.tick))
        throw new Error("Invalid current time tick");
      const previous = await context.store.getPluginData("clock", "current");
      // `summary` is for the runtimes that read this result. The stored clock
      // keeps the tick; the summary is derived from it.
      if (previous?.value?.lastTurnId === context.turnId)
        return {
          ...previous.value,
          summary: summarizeTime(
            definition,
            previous.value.tick,
            previous.value.lastDelta ?? 0,
            base.locale,
          ),
        };
      if (previous && previous.value.tick !== base.tick)
        throw new ToolError(
          "conflict",
          "World time changed since this narrative started",
          { hint: "Stop; the next turn reads the current clock." },
        );
      const next = advanceTime(definition, base.tick, request, context.random);
      const value = {
        schemaVersion: 1,
        definition,
        tick: next.tick,
        ...describeTime(definition, next.tick, base.locale),
        lastTurnId: context.turnId,
        lastDelta: next.delta,
        reason: request.reason,
      };
      const summary = summarizeTime(
        definition,
        next.tick,
        next.delta,
        base.locale,
      );
      return withPendingProposals({ ...value, summary }, [
        previous
          ? makeProposal(
              context,
              new Date().toISOString(),
              "plugin.data.update",
              {
                namespace: "clock",
                key: "current",
                ops: [
                  { op: "inc", path: "/tick", by: next.delta },
                  {
                    op: "merge",
                    value: {
                      definition,
                      ...describeTime(definition, next.tick, base.locale),
                      lastTurnId: context.turnId,
                      lastDelta: next.delta,
                      reason: request.reason,
                    },
                  },
                ],
              },
            )
          : makeProposal(context, new Date().toISOString(), "plugin.data", {
              namespace: "clock",
              key: "current",
              value,
            }),
      ]);
    },
  });
}
