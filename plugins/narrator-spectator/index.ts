import { z } from "zod";
import { compactAtSchema } from "#contracts/compaction";
import { defineStandardNarrator } from "#contracts/narrator";
import { openingsSchema } from "#contracts/opening";

const settings = z.strictObject({
  world: z.string().optional().describe("Background and rules of the world for spectator play"),
  openings: openingsSchema,
  compactAt: compactAtSchema,
});

/** Advances the story autonomously between characters so the reader can watch or nudge it along. */
export default defineStandardNarrator({
  id: "official.narrator-spectator",
  settings,
  promptPrefix: "[spectator]",
  compactLabels: { user: "Spectator", assistant: "Story" },
  extraViews: (ctx) => [
    {
      place: "ideas",
      block: {
        type: "choices",
        options: [{ label: { key: "continue" }, call: "main@1/respond", input: { text: ctx.t("continue_prompt") }, repeat: true }],
      },
    },
  ],
});
