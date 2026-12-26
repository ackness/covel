import { z } from "zod";
import { compactAtSchema } from "#contracts/compaction";
import { defineStandardNarrator } from "#contracts/narrator";
import { openingsSchema } from "#contracts/opening";

const perspectiveSchema = z.enum(["default", "first", "second", "third", "omniscient"]);
const lengthSchema = z.enum(["short", "medium", "long"]);
const dialogueSchema = z.enum(["low", "balanced", "high"]);

const STYLE_DEFAULTS = { perspective: "default", length: "medium", dialogue: "balanced" } as const;

const settings = z.strictObject({
  world: z.string().optional().describe("Background and rules of the world, sent to the narrator at the start"),
  openings: openingsSchema,
  perspective: perspectiveSchema
    .default("default")
    .describe("Narrative point of view; default keeps the world's own style")
    .meta({ player: true }),
  length: lengthSchema.default("medium").describe("Preferred length of each story passage").meta({ player: true }),
  dialogue: dialogueSchema.default("balanced").describe("Share of character dialogue versus narration").meta({ player: true }),
  note: z.string().max(400).default("").describe("Optional author's note guiding tone or focus for upcoming passages").meta({ player: true }),
  compactAt: compactAtSchema,
});

/** Only tells the story. What it means for the game is somebody else's work, once it is told. */
export default defineStandardNarrator({
  id: "official.narrator",
  settings,
  styleDefaults: STYLE_DEFAULTS,
});
