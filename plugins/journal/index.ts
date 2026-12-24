import { z } from "zod";
import { definePlugin, fail, view } from "#kernel";
import { facts } from "#contracts/facts";
import { journal } from "#contracts/journal";

/** A model rarely throws a note away by itself, so a full notebook makes it choose. */
const ROOM = 12;

/** What the player has found out, in their own notebook. */
export default definePlugin({
  id: "official.journal",
  state: { kept: z.array(z.object({ id: z.string(), text: z.string() })).default([]) },
})
  .provide(journal, {
    async note({ id, text }, ctx) {
      const notes = await ctx.state.get("kept");
      if (id !== undefined && !notes.some((note) => note.id === id)) throw fail("not_found", `No note ${id}`);
      if (text === null && id === undefined) throw fail("invalid_input", "Deleting a note requires its id");
      if (notes.some((note) => note.text === text && (id === undefined || note.id === id))) return null;
      const left = notes.filter((note) => note.id !== id && note.text !== text);
      if (text !== null && left.length >= ROOM) throw fail("conflict", ctx.t("full"));
      if (text !== null)
        left.push({ id: id ?? ctx.id("note", (id) => notes.some((note) => note.id === id)), text });
      await ctx.state.set("kept", left);
      return null;
    },
  })
  .provide(facts, {
    tell: async () => ({}),
    async check(_, ctx) {
      const notes = await ctx.state.get("kept");
      return notes.length === 0 ? "" : [ctx.t("list"), ...notes.map(({ id, text }) => `- ${id}: ${text}`), ...(notes.length >= ROOM ? [ctx.t("full")] : [])].join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const notes = await ctx.state.get("kept");
      if (notes.length === 0) return [];
      const text = notes.toReversed().map((note) => note.text).join("\n\n");
      return [{ place: "panel" as const, block: { type: "card" as const, title: { key: "title" }, text } }];
    },
  });
