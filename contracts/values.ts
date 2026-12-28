import { z } from "zod";
import { defineContract, fail, type Client } from "#kernel";

/** A number, or the name of a stage. */
export const now = z.union([z.int(), z.string()]);

export const values = defineContract("values@1", {
  methods: {
    values: {
      description: "Every value by its id, also those the player does not see.",
      input: z.null(),
      output: z.record(z.string(), now),
      effect: "read",
    },
  },
});

/** A condition must mean the same thing regardless of plugin order. */
export async function readValues(providers: Client<typeof values.methods>[]) {
  const result = new Map<string, number | string>();
  for (const provider of providers) {
    for (const [id, value] of Object.entries(await provider.values(null))) {
      if (result.has(id)) throw fail("conflict", `Several plugins provide value ${id}`);
      result.set(id, value);
    }
  }
  return result;
}
