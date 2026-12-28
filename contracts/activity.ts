import { z } from "zod";
import { defineContract, fail, type Client } from "#kernel";

/** Optional read-only contract letting focus-holding plugins (character creation, combat, openings) lock conflicting side actions. */
export const activity = defineContract("activity@1", {
  methods: {
    locked: {
      description: "Whether an active encounter or setup step currently blocks unrelated player side actions.",
      input: z.null(),
      output: z.strictObject({ locked: z.boolean(), reason: z.string().optional() }),
      effect: "read",
      callers: ["plugin"],
    },
  },
});

/** Rejects a player-initiated side action while any active focus plugin holds an exclusive lock. */
export async function requireUnlocked(providers: readonly Client<typeof activity.methods>[]): Promise<void> {
  for (const p of providers) {
    const res = await p.locked(null);
    if (res.locked) throw fail("not_allowed", res.reason ?? "Finish the current step first");
  }
}
