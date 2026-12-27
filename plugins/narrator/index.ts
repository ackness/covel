import { z } from "zod";
import { defineStandardNarrator, standardStyleFields } from "#contracts/narrator";

const STYLE_DEFAULTS = { perspective: "default", length: "medium", dialogue: "balanced" } as const;

const settings = z.strictObject({
  world: z.string().optional().describe("Background and rules of the world, sent to the narrator at the start"),
  ...standardStyleFields,
  dialogue: z.enum(["low", "balanced", "high"]).default("balanced").describe("Share of character dialogue versus narration").meta({ player: true }),
});

/** Only tells the story. What it means for the game is somebody else's work, once it is told. */
export default defineStandardNarrator({
  id: "official.narrator",
  settings,
  styleDefaults: STYLE_DEFAULTS,
});
