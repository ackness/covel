import { z } from "zod";
import { defineContract } from "#kernel";

export const after = defineContract("after@1", {
  methods: {
    after: {
      description:
        "Follow up after a passage has been told and reviewed. Runs one after the other in plugin order, so plugins that adjust state or notify listeners never conflict with the bookkeeper.",
      input: z.object({
        /** The story just before, already reviewed. */
        before: z.string(),
        /** As in `facts@1/tell`: "[player] ..." or "[event] ...". */
        news: z.string(),
        story: z.string(),
      }),
      output: z.null(),
      effect: "write",
    },
  },
});
