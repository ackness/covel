import { z } from "zod";
import { defineContract } from "#kernel";

export const journal = defineContract("journal@1", {
  methods: {
    note: {
      description:
        "Keep the player's notes current. Update or drop a note when this passage changes what it says or makes it irrelevant. Add a note only for a new fact the player may forget and will need much later, such as a promise or a clue. Skip anything another list or tool already records. Most passages need no new note.",
      input: z.object({
        id: z.string().optional().describe("For an update or deletion, the existing note's id from the list. Omit to add a note"),
        text: z.string().trim().min(1).max(300).nullable().describe("One short sentence of at most 25 words in the language of the passage. Use null to drop the note"),
      }),
      output: z.null(),
      effect: "write",
      callers: ["model", "plugin"],
    },
  },
});
