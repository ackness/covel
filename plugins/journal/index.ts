import { z } from "zod";
import { definePlugin, fail, view } from "#kernel";
import { facts } from "#contracts/facts";
import { journal, memoryTopicSchema } from "#contracts/journal";

/** A model rarely throws a note away by itself, so a full notebook makes it choose. */
const ROOM = 12;
const TOPICS = ["plot", "people", "world", "promise"] as const;
const noteSchema = z.object({ id: z.string(), text: z.string(), topic: memoryTopicSchema.optional() });

/** Core memories the player and narrator need to remember across a long story. */
export default definePlugin({
  id: "official.journal",
  state: { kept: z.array(noteSchema).default([]) },
})
  .provide(journal, {
    async note({ id, text, topic }, ctx) {
      const notes = await ctx.state.get("kept");
      const existing = id !== undefined ? notes.find((note) => note.id === id) : undefined;
      if (id !== undefined && !existing) throw fail("not_found", `No note ${id}`);
      if (text === null && id === undefined) throw fail("invalid_input", "Deleting a note requires its id");
      const sameText = id === undefined && text !== null ? notes.find((note) => note.text === text) : undefined;
      const nextTopic = topic ?? existing?.topic ?? sameText?.topic;
      if (notes.some((note) => note.text === text && note.topic === nextTopic && (id === undefined || note.id === id))) return null;
      const left = notes.filter((note) => note.id !== id && note.text !== text);
      if (text !== null && left.length >= ROOM) throw fail("conflict", ctx.t("full"));
      if (text !== null) {
        const entry = {
          id: id ?? sameText?.id ?? ctx.id("note", (candidate) => notes.some((note) => note.id === candidate)),
          text,
          ...(nextTopic ? { topic: nextTopic } : {}),
        };
        left.push(entry);
      }
      await ctx.state.set("kept", left);
      return null;
    },
  })
  .provide(facts, {
    async tell(_, ctx) {
      const notes = await ctx.state.get("kept");
      return Object.fromEntries(
        notes.map(({ id, topic, text }) => [
          `memory/${id}`,
          topic ? ctx.t("fact_topic", { topic: ctx.t(`topic_${topic}`), text }) : ctx.t("fact", { text }),
        ]),
      );
    },
    async check(_, ctx) {
      const notes = await ctx.state.get("kept");
      if (notes.length === 0) return "";
      const lines = notes.map(({ id, topic, text }) => (topic ? `- ${id} [${topic}]: ${text}` : `- ${id}: ${text}`));
      return [ctx.t("list"), ...lines, ...(notes.length >= ROOM ? [ctx.t("full")] : [])].join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const notes = await ctx.state.get("kept");
      if (notes.length === 0) return [];
      const reversed = notes.toReversed();
      if (reversed.every((note) => !note.topic)) {
        return [{ place: "panel" as const, block: { type: "card" as const, title: { key: "title" }, text: reversed.map((n) => n.text).join("\n\n") } }];
      }
      const cards = [];
      for (const topic of [...TOPICS, undefined]) {
        const group = reversed.filter((note) => note.topic === topic);
        if (group.length === 0) continue;
        cards.push({
          place: "panel" as const,
          block: {
            type: "card" as const,
            title: { key: topic ? `topic_${topic}` : "title" },
            text: group.map((n) => n.text).join("\n\n"),
          },
        });
      }
      return cards;
    },
  });
