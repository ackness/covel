import { z } from "zod";
import { appendOnly, definePlugin, view } from "#kernel";
import { facts } from "#contracts/facts";
import { journal } from "#contracts/journal";

/** Enough to notice that something has been written down already. */
const RECENT = 15;

/** What the player has found out, in their own notebook. */
export const journalPlugin = definePlugin({ id: "official.journal", state: { notes: appendOnly(z.string()) } })
  .provide(journal, {
    async note({ text }, ctx) {
      if (!(await ctx.state.get("notes")).includes(text)) await ctx.state.append("notes", text);
      return null;
    },
  })
  .provide(facts, {
    tell: async () => ({}),
    async check(_, ctx) {
      const notes = (await ctx.state.get("notes")).slice(-RECENT);
      return notes.length === 0 ? "" : [ctx.t("list"), ...notes.map((note) => `- ${note}`)].join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const notes = await ctx.state.get("notes");
      if (notes.length === 0) return [];
      const text = notes.toReversed().join("\n\n");
      return [{ place: "panel" as const, block: { type: "card" as const, title: { key: "title" }, text } }];
    },
  });
