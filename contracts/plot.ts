import { z } from "zod";
import { defineContract } from "#kernel";

export const plot = defineContract("plot@1", {
  methods: {
    happened: {
      description: "A point of the plot from the list has completely happened by the end of this passage.",
      input: z.object({ id: z.string().describe("Its id from the list") }),
      output: z.null(),
      effect: "write",
      callers: ["model", "plugin"],
    },
  },
});
