import { z } from "zod";
import { defineContract } from "#kernel";
import { now } from "./values.ts";

/** For whoever wants to act when a value of the world changes. It runs inside the same step; if it fails, the value stays as it was. */
export const changes = defineContract("changes@1", {
  methods: {
    changed: {
      description: "A value has just changed. It may be one the player does not see.",
      input: z.object({ id: z.string(), before: now, now }),
      output: z.null(),
      effect: "write",
    },
  },
});
