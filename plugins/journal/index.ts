import { z } from "zod";
import { definePlugin, fail, view, type Text } from "#kernel";
import { facts } from "#contracts/facts";
import { journal, memoryTopicSchema } from "#contracts/journal";

/** A model rarely throws a note away by itself, so a full notebook makes it choose. */
const ROOM = 12;
const TOPICS = ["plot", "people", "world", "promise"] as const;
const noteSchema = z.object({ id: z.string(), text: z.string(), topic: memoryTopicSchema.optional() });
const blockSchema = z.strictObject({ id: z.string().trim().min(1).max(60), name: z.string().trim().min(1).max(80), hint: z.string().trim().max(240).default("") });
const settings = z.strictObject({ blocks: z.array(blockSchema).max(12).default([]).describe("Optional structured memory sections declared by the world") })
  .refine(({ blocks }) => new Set(blocks.map((b) => b.id)).size === blocks.length, "block ids must be unique");

/** Core memories the player and narrator need to remember across a long story. */
export default definePlugin({ id: "official.journal", state: { kept: z.array(noteSchema).default([]) }, settings })
  .provide(journal, {
    async note({ id, text, topic }, ctx) {
      const notes = await ctx.state.get("kept"), blockIds = new Set(ctx.settings.blocks.map((b) => b.id));
      const existing = id !== undefined ? notes.find((note) => note.id === id) : undefined;
      const declared = id !== undefined && blockIds.has(id);
      if (id !== undefined && !existing && !declared) throw fail("not_found", `No note ${id}`);
      if (text === null && id === undefined) throw fail("invalid_input", "Deleting a note requires its id");
      if (text === null && !existing && declared) return null;
      const sameText = id === undefined && text !== null ? notes.find((n) => n.text === text && !blockIds.has(n.id)) : undefined;
      const nextTopic = declared ? undefined : topic ?? existing?.topic ?? sameText?.topic;
      if (notes.some((n) => n.text === text && n.topic === nextTopic && (id === undefined ? !blockIds.has(n.id) : n.id === id))) return null;
      const left = notes.filter((n) => n.id !== id && (declared || n.text !== text || blockIds.has(n.id)));
      if (text !== null && !declared && left.filter((n) => !blockIds.has(n.id)).length >= ROOM) throw fail("conflict", ctx.t("full"));
      if (text !== null) {
        left.push({
          id: id ?? sameText?.id ?? ctx.id("note", (c) => notes.some((n) => n.id === c) || blockIds.has(c)),
          text, ...(nextTopic ? { topic: nextTopic } : {}),
        });
      }
      await ctx.state.set("kept", left);
      return null;
    },
  })
  .provide(facts, {
    async tell(_, ctx) {
      const notes = await ctx.state.get("kept"), byBlock = new Map(ctx.settings.blocks.map((b) => [b.id, b.name]));
      return Object.fromEntries(notes.map(({ id, topic, text }) => {
        const label = byBlock.get(id) ?? (topic ? (byBlock.get(topic) ?? ctx.t(`topic_${topic}`)) : undefined);
        return [`memory/${id}`, label ? ctx.t("fact_topic", { topic: label, text }) : ctx.t("fact", { text })];
      }));
    },
    async check(_, ctx) {
      const notes = await ctx.state.get("kept"), blocks = ctx.settings.blocks;
      if (!notes.length && !blocks.length) return "";
      const blockIds = new Set(blocks.map((b) => b.id)), free = notes.filter((n) => !blockIds.has(n.id));
      const blockLines = blocks.map((b) => `- ${b.id} [${b.name}]${b.hint ? ` (${b.hint})` : ""}: ${notes.find((n) => n.id === b.id)?.text ?? ctx.t("block_empty")}`);
      const freeLines = free.map(({ id, topic, text }) => (topic ? `- ${id} [${topic}]: ${text}` : `- ${id}: ${text}`));
      return [
        ...(blockLines.length ? [ctx.t("blocks_list"), ...blockLines] : []),
        ...(freeLines.length ? [ctx.t("list"), ...freeLines, ...(free.length >= ROOM ? [ctx.t("full")] : [])] : []),
      ].join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const notes = await ctx.state.get("kept"), blocks = ctx.settings.blocks;
      if (!notes.length) return [];
      const reversed = notes.toReversed(), blockIds = new Set(blocks.map((b) => b.id)), used = new Set<string>();
      const cards: { place: "panel"; block: { type: "card"; title: Text; text: string } }[] = [];
      for (const b of blocks) {
        const group = reversed.filter((n) => n.id === b.id || (!blockIds.has(n.id) && n.topic === b.id));
        if (!group.length) continue;
        for (const n of group) used.add(n.id);
        cards.push({ place: "panel", block: { type: "card", title: b.name, text: group.map((n) => n.text).join("\n\n") } });
      }
      const rest = reversed.filter((n) => !used.has(n.id));
      if (rest.length && rest.every((n) => !n.topic)) cards.push({ place: "panel", block: { type: "card", title: { key: "title" }, text: rest.map((n) => n.text).join("\n\n") } });
      else for (const topic of [...TOPICS, undefined]) {
        const group = rest.filter((n) => n.topic === topic);
        if (group.length) cards.push({ place: "panel", block: { type: "card", title: { key: topic ? `topic_${topic}` : "title" }, text: group.map((n) => n.text).join("\n\n") } });
      }
      return cards;
    },
  });
