import { z } from "zod";
import { defineContract, type Json } from "#kernel";

const json = z.json() as z.ZodType<Json>;

export const watchIdSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/, "Invalid watch id")
  .refine((id) => !(id in Object.prototype) && id !== "__proto__" && id !== "prototype" && id !== "constructor", "Reserved watch id");
export const watchOutcomeSchema = z.enum(["completed", "expired", "cleared"]);
export type WatchOutcome = z.infer<typeof watchOutcomeSchema>;

export const signalKindSchema = z.enum(["published", "updated", "completed", "expired", "cleared"]);
export type SignalKind = z.infer<typeof signalKindSchema>;

const deadline = z.union([z.strictObject({ elapsed: z.int().positive() }), z.strictObject({ turn: z.int().positive() })]);
const places = z.array(z.string().trim().min(1).max(80)).max(32);

export const initialWatchSchema = z.strictObject({
  id: watchIdSchema.optional(),
  target: z.string().trim().min(1).max(80).describe('Use "player", "world", or the affected character, place, item, faction or draft. For physical absences use the cast id.'),
  state: z.string().trim().min(1).max(240).describe("Clear natural-language description of the ongoing state"),
  impact: z.string().trim().min(1).max(240).optional(),
  endWhen: z.string().trim().min(1).max(240).optional(),
  expiresAt: deadline.optional(),
  absentFrom: places.min(1).optional(),
});
export const watchRecordSchema = initialWatchSchema.extend({
  id: watchIdSchema,
  managed: z.literal(true).optional(),
  since: z.int().min(0),
  sinceTime: z.string().trim().min(1).max(120).optional(),
});
export type WatchRecord = z.infer<typeof watchRecordSchema>;

export const watchSignalSchema = z.strictObject({
  kind: signalKindSchema,
  record: watchRecordSchema,
  reason: z.string().max(240).optional(),
});
export type WatchSignal = z.infer<typeof watchSignalSchema>;

export const watch = defineContract("watch@1", {
  methods: {
    publish: {
      description:
        "Record or update a temporary established public state that continues to affect actions, availability, or concrete pending obligations with an expected end (e.g. bound hands, injuries, poison, active absences, hazards, concrete pending duties). Standing house rules, permanent SOPs, stable division of labor, and recurring policies belong in journal--never put them in watch with fabricated endWhen like 'until X changes their mind'. Only set absentFrom when a character has actually departed or is currently unable to attend, never for a future scheduled trip not yet started. Skip one-off interactions, attitude speculation, and hypothetical consequences. Keep unrelated obligations in separate watches instead of one compound multi-task endWhen. Omit id to create; pass existing id and original target to update or trim only a narration-confirmed completed sub-condition without adding unconfirmed actions, extra endWhen conditions, or fixed traits. Never record hidden secrets here.",
      input: initialWatchSchema.extend({
        id: watchIdSchema.optional().describe("Existing watch id to update, evolve, or partially relax, or a stable id when publishing; omit to generate one"),
        newOccurrence: z.boolean().optional().describe("Set true only to start a distinct occurrence with an inactive id. Never use for an edit or extension."),
        impact: z.string().trim().max(240).optional().describe("Optional practical effect while active; pass empty string when updating to clear"),
        endWhen: z.string().trim().max(240).optional().describe("Optional natural-language condition under which this state ends; pass empty string when updating to clear"),
        expiresAt: deadline.nullish().describe("Absolute world clock part (elapsed) or completed player turn (turn). Use null to remove a deadline."),
        absentFrom: places.optional().describe("Exact place ids the target cast member cannot physically visit right now because they have already departed or are currently unable to attend (never set for a future scheduled trip). Use [] to lift the restriction."),
        managed: z.literal(true).optional().describe("Plugins only. Only a gameplay action may end this record."),
      }),
      output: watchRecordSchema,
      effect: "write",
      callers: ["model", "plugin"],
    },
    resolve: {
      description:
        "End an active watched state when it is clearly completed, expired, healed, or cleared. Only pass an id from the active watch list.",
      input: z.strictObject({
        id: watchIdSchema.describe("Active watch id from the list"),
        outcome: watchOutcomeSchema.default("cleared").describe("Why it ended: completed, expired, or cleared"),
        reason: z.string().trim().max(240).default("").describe("Brief evidence-based reason"),
      }),
      output: watchRecordSchema,
      effect: "write",
      callers: ["model", "plugin"],
    },
    list: {
      description: "Read currently active watched states, optionally filtered by target or player-relevant scope.",
      input: z
        .strictObject({
          target: z.string().trim().min(1).max(80).optional(),
          scope: z.enum(["player"]).optional(),
          extra: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
        })
        .refine((v) => !(v.target && v.scope), "target and scope cannot be combined")
        .refine((v) => !v.extra || v.scope !== undefined, "extra requires scope")
        .default({}),
      output: z.array(watchRecordSchema),
      effect: "read",
      callers: ["player", "plugin"],
    },
    review: {
      description: "Batch-evaluate active watched states against current context and authoritative state, resolving any whose end condition is clearly satisfied.",
      input: z
        .strictObject({
          context: z.string().max(16_000),
          input: z.string().max(4_000).optional(),
          state: json.optional(),
          auto: z.boolean().default(false),
          scope: z.enum(["player"]).optional(),
          extra: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
        })
        .refine((v) => !v.extra || v.scope !== undefined, "extra requires scope"),
      output: z.strictObject({ checked: z.int().min(0), changed: z.array(watchSignalSchema) }),
      effect: "write",
      callers: ["plugin"],
    },
    autoReview: {
      description: "Report whether automatic semantic watch review is active.",
      input: z.null(), output: z.boolean(), effect: "read", callers: ["plugin"],
    },
    verifyAbsence: {
      description: "Verify whether active absences blocking a character from a place have ended in the current turn.",
      input: z.strictObject({ target: z.string().trim().min(1).max(80), place: z.string().trim().min(1).max(80) }),
      output: z.boolean(), effect: "write", callers: ["plugin"], optional: true,
    },
  },
});

export const signals = defineContract("signals@1", {
  methods: {
    changed: {
      description: "Transactional notification invoked synchronously when a watched state is published, updated, completed, expired, or cleared.",
      input: watchSignalSchema,
      output: z.null(),
      effect: "write",
      callers: ["plugin"],
    },
  },
});

/** Formats a watch record into a concise natural-language summary line for prompts and facts. */
export function formatWatchLine(record: WatchRecord): string {
  const details = [
    ...(record.managed ? ["managed: true"] : []),
    ...(record.impact ? [`impact: ${record.impact}`] : []),
    ...(record.endWhen ? [`ends when: ${record.endWhen}`] : []),
    ...(record.expiresAt ? [`expiresAt: ${JSON.stringify(record.expiresAt)}`] : []),
    ...(record.absentFrom ? [`absentFrom: ${record.absentFrom.join(", ")}`] : []),
    ...(record.sinceTime ? [`since: ${record.sinceTime}`] : []),
  ];
  return details.length > 0
    ? `[${record.id}] ${record.target}: ${record.state} (${details.join("; ")})`
    : `[${record.id}] ${record.target}: ${record.state}`;
}
