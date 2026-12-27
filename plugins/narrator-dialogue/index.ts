import { z } from "zod";
import { defineStandardNarrator, standardStyleFields } from "#contracts/narrator";

const STYLE_DEFAULTS = { perspective: "default", length: "medium" } as const;

const settings = z.strictObject({
  world: z.string().optional().describe("Background and rules of the world, sent to the dialogue narrator at the start"),
  ...standardStyleFields,
});

/** Tells the story as plain-text dialogue lines (`Name: "..."`) and narration beats behind `main@1`. */
export default defineStandardNarrator({
  id: "official.narrator-dialogue",
  settings,
  styleDefaults: STYLE_DEFAULTS,
});
