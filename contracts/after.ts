import { z } from "zod";
import { defineContract } from "#kernel";
import { review } from "./review.ts";

export const after = defineContract("after@1", {
  methods: {
    after: {
      description:
        "Follow up after a passage has been told and reviewed. Runs one after the other in plugin order, so plugins that adjust state or notify listeners never conflict with the bookkeeper.",
      input: review.methods.review.input,
      output: z.null(),
      effect: "write",
    },
  },
});
