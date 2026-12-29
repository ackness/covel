import { z } from "zod";
import { defineContract } from "#kernel";

export const modifierSchema = z.object({
  /** Short label shown on the check card and told to the narrator. */
  reason: z.string().trim().min(1),
  /** Equipped source in items@1/list, when the modifier depends on an item. */
  itemId: z.string().min(1).optional(),
  /** Added to a roll-over total, a roll-under target, or a dice pool's dice count. */
  bonus: z.int().optional(),
  /** Sets the base rating directly (such as a percentile skill or pool size). */
  rating: z.int().optional(),
  /** Shifts difficulty steps harder (> 0) or easier (< 0). */
  steps: z.int().min(-3).max(3).optional(),
});
export type CheckModifier = z.infer<typeof modifierSchema>;

export const modifiers = defineContract("modifiers@1", {
  methods: {
    forCheck: {
      description: "Read-only bonuses, ratings, or difficulty shifts that apply to a check.",
      input: z.object({
        kind: z.string().default(""),
        what: z.string().default(""),
        person: z.string().default(""),
        system: z.enum(["d20", "percentile", "pool"]).default("d20"),
      }),
      output: z.array(modifierSchema),
      effect: "read",
    },
  },
});
