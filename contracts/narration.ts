import { z } from "zod";
import { defineContract } from "#kernel";

/** Request the next passage. Only facts@1 supplies context for the fixed event. */
export const narration = defineContract("narration@1", {
  methods: {
    continue: { input: z.null(), output: z.null(), effect: "write", callers: ["plugin"] },
  },
});
