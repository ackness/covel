import { z } from "zod";
import { defineContract, kernel } from "#kernel";

const empty = z.array(z.string()).max(0).default([]);
export const propose = defineContract("propose@1", {
  methods: {
    propose: {
      input: z.object({ text: z.string().trim().min(1) }),
      output: kernel.methods.change.input.omit({ set: true }).extend({ on: empty, off: empty, note: z.string().trim().min(1).optional() }).strict(),
      // Asking the model costs money, even though no step is saved.
      effect: "write",
      callers: ["player"],
    },
  },
});
export type Proposal = z.output<typeof propose.methods.propose.output>;
