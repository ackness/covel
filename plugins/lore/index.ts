import { z } from "zod";
import { appendOnly, definePlugin, view } from "#kernel";
import { facts } from "#contracts/facts";

const settings = z.object({
  entries: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      /** Other words that mean the same. */
      keys: z.array(z.string()).default([]),
      /** For the narrator. */
      text: z.string(),
      /** For the player. */
      about: z.string().optional(),
      person: z.boolean().default(false),
      image: z.string().optional(),
    }),
  ),
});
/** More at once would drown what the player just said; the rest comes when it is mentioned again. */
const AT_ONCE = 4;

/**
 * Tells the narrator about people and places when they first come up, instead of everything at the start.
 * Assumes that a long prompt costs money and makes models overlook things.
 */
export const lore = definePlugin({ id: "official.lore", state: { told: appendOnly(z.string()) } })
  .provide(facts, {
    async tell({ news, before }, ctx) {
      const { entries } = settings.parse(ctx.settings);
      const told = await ctx.state.get("told");
      const passage = `${before}\n${news}`.toLowerCase();
      const found = entries
        .filter((entry) => !told.includes(entry.id) && [entry.name, ...entry.keys].some((word) => passage.includes(word.toLowerCase())))
        .slice(0, AT_ONCE);
      for (const { id } of found) await ctx.state.append("told", id);
      return found.map(({ name, text }) => `${name}: ${text}`).join("\n");
    },
    check: async () => "",
  })
  .provide(view, {
    async show(_, ctx) {
      const told = await ctx.state.get("told");
      return settings
        .parse(ctx.settings)
        .entries.filter((entry) => entry.person && told.includes(entry.id))
        .map(({ name, about, image }) => ({ place: "panel" as const, block: { type: "card" as const, title: name, text: about, image } }));
    },
  });
