import { z } from "zod";
import { compactAtSchema } from "#contracts/compaction";
import { defineStandardNarrator } from "#contracts/narrator";
import { openingsSchema } from "#contracts/opening";

const settings = z.strictObject({
  world: z.string().optional().describe("Background and setting of the campaign"),
  party: z.string().optional().describe("Protagonist or party members played by the model"),
  openings: openingsSchema,
  compactAt: compactAtSchema,
});

/** Reverses roles behind `main@1`: the human acts as Game Master while the model plays the party. */
export default defineStandardNarrator({
  id: "official.narrator-gm",
  settings,
  promptPrefix: "[gm]", hookPrefix: "[gm]",
  compactLabels: { user: "GM", assistant: "Party" },
  buildSystem(ctx, language) {
    const { world, party } = ctx.settings;
    const parts = [ctx.t("rules", { language }), party && ctx.t("party", { party }), world].filter(Boolean);
    return { role: "system", text: parts.join("\n\n") };
  },
});
