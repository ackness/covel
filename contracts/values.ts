import { z } from "zod";
import { defineContract, fail, type Client } from "#kernel";

/** A number, or the name of a stage. */
export const now = z.union([z.int(), z.string()]);

export const valueConditions = z.record(z.string(), z.union([
  z.array(z.string()).min(1),
  z.strictObject({ min: z.int().optional(), max: z.int().optional() }),
]));

export function validCondition(ifMap: z.infer<typeof valueConditions>, vals: ReadonlyMap<string, number | string>) {
  const entries = Object.entries(ifMap);
  return entries.length > 0 && entries.every(([key, want]) => {
    const now = vals.get(key);
    if (now === undefined) return false;
    return Array.isArray(want) ? typeof now === "string" && want.length > 0
      : typeof now === "number" && (want.min !== undefined || want.max !== undefined) && (want.min === undefined || want.max === undefined || want.min <= want.max);
  });
}

export function holds(current: ReadonlyMap<string, number | string>, conditions: z.infer<typeof valueConditions>) {
  return Object.entries(conditions).every(([id, want]) => {
    const value = current.get(id);
    if (Array.isArray(want)) return typeof value === "string" && want.includes(value);
    return typeof value === "number" && value >= (want.min ?? -Infinity) && value <= (want.max ?? Infinity);
  });
}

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
