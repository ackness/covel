import { z } from "zod";
import { appendOnly, definePlugin, view } from "#kernel";
import { facts } from "#contracts/facts";

const settings = z.strictObject({
  entries: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      keys: z.array(z.string()).default([]).describe("Other words that mean the same"),
      text: z.string().describe("For the narrator"),
      always: z.boolean().optional().describe("Tell the narrator even before the entry comes up"),
      about: z.string().optional().describe("For the player"),
      person: z.boolean().default(false).describe("Show as a character card in the panel once met"),
      image: z.string().optional().describe("Picture for the card"),
    }),
  ).meta({ description: "People and places the narrator learns when mentioned or marked always", grows: true }),
});
/** More at once would drown what the player just said; the rest comes when it is mentioned again. */
const AT_ONCE = 4;

/**
 * Introduces lore as it comes up, since long prompts cost more and can make models overlook things.
 */
export const lore = definePlugin({ id: "official.lore", state: { told: appendOnly(z.string()) }, settings })
  .provide(facts, {
    async tell({ news, before }, ctx) {
      const { entries } = ctx.settings;
      const met = await ctx.state.get("told");
      const passage = `${before}\n${news}`.toLowerCase();
      const found = entries
        .filter((entry) => !met.includes(entry.id) && [entry.name, ...entry.keys].some((word) => passage.includes(word.toLowerCase())))
        .slice(0, AT_ONCE);
      for (const { id } of found) {
        met.push(id);
        await ctx.state.append("told", id);
      }
      return Object.fromEntries(entries.flatMap(({ id, name, text, always }) => (always || met.includes(id) ? [[`lore/${id}`, `${name}: ${text}`]] : [])));
    },
    check: async () => "",
  })
  .provide(view, {
    async show(_, ctx) {
      const met = await ctx.state.get("told");
      return ctx.settings.entries
        .filter((entry) => entry.person && met.includes(entry.id))
        .map(({ name, about, image }) => ({ place: "panel" as const, block: { type: "card" as const, title: name, text: about, image } }));
    },
  });
