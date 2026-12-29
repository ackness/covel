import { z } from "zod";
import { defineContract } from "#kernel";

/** Whoever keeps something that a model has to know. */
export const facts = defineContract("facts@1", {
  methods: {
    tell: {
      description: "All current facts for the narrator, by stable id prefixed with the subject. Each text stands on its own.",
      input: z.object({
        /** Begins with "[player]" when the player said or did something, with "[event]" when the game reported it. */
        news: z.string(),
        /** The passage before that. */
        before: z.string(),
      }),
      output: z.record(z.string(), z.string()),
      effect: "write",
    },
    check: {
      description: "What the bookkeeper has to look out for. Give fixed rules separately from current facts so they can be cached.",
      input: z.null(),
      output: z.union([z.string(), z.object({ rules: z.string(), current: z.string() })]),
      effect: "read",
    },
  },
});

/** Computes added, changed, and cleared facts in provider order against previously told records (or resyncs all active facts on compaction when `reset` is true). */
export function diffFacts(
  previous: readonly Record<string, string | null>[],
  groups: readonly (readonly [string, string][])[],
  reset = false,
): { groups: string[][]; gone: [string, string][]; changes: Record<string, string | null> } {
  const prev = new Map(previous.flatMap(Object.entries<string | null>));
  const told = reset ? new Map<string, string | null>() : new Map(prev);
  const changes: Record<string, string | null> = {};
  const added: string[][] = [];
  for (const entries of groups) {
    const fresh = entries.filter(([id, text]) => told.get(id) !== text);
    for (const [id] of entries) {
      told.delete(id);
      prev.delete(id);
    }
    for (const [id, text] of fresh) changes[id] = text;
    if (fresh.length > 0) added.push(fresh.map(([, text]) => text));
  }
  const gone = [...(reset ? prev : told)].filter(([, text]) => text !== null) as [string, string][];
  for (const [id] of gone) changes[id] = null;
  return { groups: added, gone, changes };
}
