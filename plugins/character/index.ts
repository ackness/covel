import { z } from "zod";
import { definePlugin, every, fail, kernel, main, view, type Block, type Ctx } from "#kernel";
import { changes } from "#contracts/changes";
import { character } from "#contracts/character";
import { facts } from "#contracts/facts";
import { items } from "#contracts/items";
import { modifiers } from "#contracts/modifiers";
import { values } from "#contracts/values";
import {
  attributeMod,
  attributeModifier,
  attributeSchema,
  checkPointBuySetup,
  pointBuySchema,
  scoreCost,
  signed,
  totalSpent,
  validateAllocation,
  type Attribute,
} from "./points.ts";

const optionSchema = z.strictObject({
  id: z.string().describe("Unique across all questions"),
  name: z.string(),
  about: z.string().default("").describe("For the player, and for whoever judges what the character can do"),
  tell: z.string().default("").describe("More, only for the narrator"),
  items: z.array(z.strictObject({ name: z.string(), about: z.string().default(""), count: z.int().min(1).default(1) })).default([]).describe("Belongings gained when chosen"),
});
const questionSchema = z.strictObject({ id: z.string(), title: z.string(), options: z.array(optionSchema).min(1) });
const settings = z
  .strictObject({
    questions: z.array(questionSchema).default([]).describe("Asked in order before the story begins"),
    attributes: z.array(attributeSchema).default([]).describe("Character attributes available for checks and combat"),
    pointBuy: pointBuySchema.optional().describe("Starting point-buy allocation rules for attributes"),
  })
  .superRefine(({ questions, attributes, pointBuy }, issue) => {
    const ids = questions.flatMap(({ options }) => options.map(({ id }) => id));
    if (new Set(ids).size !== ids.length) issue.addIssue({ code: "custom", message: "two options have the same id" });
    const problem = checkPointBuySetup(attributes, pointBuy);
    if (problem) issue.addIssue({ code: "custom", message: problem });
  });

const uses = { kernel, items: every(items), listeners: every(changes) };
const state = {
  /** The answers so far, in the order of the questions; null when nobody was asked. */
  chosen: z.array(z.string()).nullable().default(null),
  /** Attribute scores during or after point buy; null uses each attribute's base. */
  alloc: z.record(z.string(), z.int()).nullable().default(null),
  /** True once starting point buy has been committed. */
  allocated: z.boolean().default(false),
  /** What the player says about their character; with it the story begins. */
  words: z.string().nullable().default(null),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

const line = (title: string, { name, about }: z.infer<typeof optionSchema>) => `- ${title}: ${name}${about && ` (${about})`}`;
const attrValue = (attr: Attribute, val: number) => (attr.formula === "score" ? `${val} (${signed(attributeMod(attr, val))})` : String(val));

/** What was answered, what attribute scores hold, and what creation step is open. */
async function current(ctx: C) {
  const { questions, attributes, pointBuy } = ctx.settings;
  const asked = await ctx.state.get("chosen");
  const chosen = asked ?? [];
  const answers = chosen.map((id, i) => ({ title: questions[i]!.title, option: questions[i]!.options.find((option) => option.id === id)! }));
  const open = asked ? questions[chosen.length] : undefined;
  const stored = await ctx.state.get("alloc");
  const scores = Object.fromEntries(attributes.map((a) => [a.id, stored?.[a.id] ?? a.base]));
  const allocated = await ctx.state.get("allocated");
  const buying = Boolean(asked && !open && attributes.length > 0 && pointBuy && pointBuy.budget > 0 && !allocated);
  return { asked: asked !== null, chosen, answers, open, scores, buying, pointBuy, attributes, words: await ctx.state.get("words") };
}

/** Asks what the world wants to know about the player's character and then lets the story begin. */
export default definePlugin({ id: "official.character", uses, state, settings })
  .provide(main, {
    async takeOver(_, ctx) {
      await ctx.state.set("chosen", []);
      const { open, buying, pointBuy } = await current(ctx);
      if (open) await ctx.show({ type: "text", text: { key: "begin" } });
      else if (buying) await ctx.show({ type: "text", text: { key: "allocate_intro", values: { budget: pointBuy!.budget } } });
      else await ctx.show({ type: "text", text: { key: "describe" } });
      return null;
    },
    async respond({ text }, ctx) {
      const { open, buying } = await current(ctx);
      if (open) {
        await ctx.show({ type: "text", text: { key: "choose" } });
        return null;
      }
      if (buying) {
        await ctx.show({ type: "text", text: { key: "allocate_first" } });
        return null;
      }
      await ctx.state.set("words", text);
      return ctx.use.kernel.handoff({ data: { reason: "start" } });
    },
  })
  .provide(character, {
    async choose({ option: id }, ctx) {
      const { chosen, open } = await current(ctx);
      const option = open?.options.find((option) => option.id === id);
      if (!open || !option) throw fail("not_allowed", `${id} answers no open question`);
      await ctx.state.set("chosen", [...chosen, id]);
      await ctx.show({ type: "text", text: { key: "chosen", values: { title: open.title, name: option.name } } });
      for (const keeper of ctx.use.items) for (const item of option.items) await keeper.gain(item);
      const after = await current(ctx);
      if (!after.open) {
        if (after.buying) await ctx.show({ type: "text", text: { key: "allocate_intro", values: { budget: after.pointBuy!.budget } } });
        else await ctx.show({ type: "text", text: { key: "describe" } });
      }
      return null;
    },
    async adjust({ id, by }, ctx) {
      const { buying, pointBuy, attributes, scores } = await current(ctx);
      if (!buying || !pointBuy) throw fail("not_allowed", "Attribute point buy is not open");
      const attr = attributes.find((a) => a.id === id);
      if (!attr) throw fail("not_found", `No attribute ${id}`);
      const next = scores[id]! + by;
      const lo = pointBuy.costs ? attr.base : attr.min;
      if (next < lo || next > attr.max) throw fail("invalid_input", `${id} must lie between ${lo} and ${attr.max}`);
      const updated = { ...scores, [id]: next };
      const spent = totalSpent(attributes, updated, pointBuy);
      if (spent > pointBuy.budget) throw fail("invalid_input", `Not enough points left (${pointBuy.budget - totalSpent(attributes, scores, pointBuy)} remaining)`);
      await ctx.state.set("alloc", updated);
      return null;
    },
    async allocate({ scores: submitted }, ctx) {
      const { buying, pointBuy, attributes } = await current(ctx);
      if (!buying || !pointBuy) throw fail("not_allowed", "Attribute point buy is not open");
      const checked = validateAllocation(attributes, submitted, pointBuy);
      await ctx.state.set("alloc", checked);
      await ctx.state.set("allocated", true);
      for (const attr of attributes) {
        const now = checked[attr.id]!;
        if (now !== attr.base) for (const listener of ctx.use.listeners) await listener.changed({ id: attr.id, before: attr.base, now });
      }
      const summary = attributes.map((a) => `${a.name} ${attrValue(a, checked[a.id]!)}`).join(", ");
      await ctx.show({ type: "text", text: { key: "allocated", values: { list: summary } } });
      await ctx.show({ type: "text", text: { key: "describe" } });
      return null;
    },
    async attributes(_, ctx) {
      const { attributes, scores } = await current(ctx);
      return attributes.map((a) => {
        const value = scores[a.id]!;
        return { id: a.id, name: a.name, value, mod: attributeMod(a, value), min: a.min, max: a.max, kinds: a.kinds };
      });
    },
  })
  .provide(values, {
    async values(_, ctx) {
      const { attributes, scores } = await current(ctx);
      return Object.fromEntries(attributes.map((a) => [a.id, scores[a.id]!]));
    },
  })
  .provide(modifiers, {
    async forCheck({ kind, system }, ctx) {
      const { attributes, scores } = await current(ctx);
      return attributeModifier(attributes, scores, kind, system);
    },
  })
  .provide(facts, {
    async tell(_, ctx): Promise<Record<string, string>> {
      const { answers, words, attributes, scores } = await current(ctx);
      if (words === null) return {};
      const list = answers.map(({ title, option }) => `${line(title, option)}${option.tell && `. ${option.tell}`}`).join("\n");
      const attrs = attributes.map((a) => `${a.name}: ${attrValue(a, scores[a.id]!)}`).join(", ");
      return {
        character: ctx.t("tell", { list, words: JSON.stringify(words) }),
        ...(attributes.length > 0 && { "character/attributes": ctx.t("attributes_tell", { list: attrs }) }),
      };
    },
    async check(_, ctx) {
      const { answers, attributes, scores } = await current(ctx);
      const parts = [
        ...(answers.length > 0 ? [ctx.t("list"), ...answers.map(({ title, option }) => line(title, option))] : []),
        ...(attributes.length > 0
          ? [ctx.t("attributes_list"), ...attributes.map((a) => `- ${a.id}: ${a.name} ${attrValue(a, scores[a.id]!)}${a.about ? ` (${a.about})` : ""}`)]
          : []),
      ];
      return parts.join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const { asked, answers, open, buying, pointBuy, attributes, scores, words } = await current(ctx);
      if (!asked) return [];
      const at = (place: "focus" | "ideas", block: Block) => ({ place, block });
      if (open)
        return [
          at("focus", { type: "card", title: open.title, rows: open.options.map(({ name, about }) => ({ name, value: about })) }),
          at("focus", { type: "choices", options: open.options.map(({ id, name }) => ({ label: name, call: "character@1/choose", input: { option: id } })) }),
        ];
      if (buying && pointBuy) {
        const left = pointBuy.budget - totalSpent(attributes, scores, pointBuy);
        const rows = attributes.map((a) => {
          const val = scores[a.id]!;
          return { name: a.name, value: attrValue(a, val), share: (val - a.min) / (a.max - a.min) };
        });
        const up = attributes.flatMap((a) => {
          const val = scores[a.id]!;
          if (val >= a.max) return [];
          const cost = scoreCost(a, val + 1, pointBuy) - scoreCost(a, val, pointBuy);
          return cost <= left
            ? [{ label: { key: "raise", values: { name: a.name, next: val + 1, cost } }, call: "character@1/adjust", input: { id: a.id, by: 1 } }]
            : [];
        });
        const down = attributes.flatMap((a) => {
          const val = scores[a.id]!;
          const lo = pointBuy.costs ? a.base : a.min;
          return val > lo ? [{ label: { key: "lower", values: { name: a.name, next: val - 1 } }, call: "character@1/adjust", input: { id: a.id, by: -1 } }] : [];
        });
        const done = left === 0 || !pointBuy.exact ? [{ label: { key: "finish_allocate" }, call: "character@1/allocate", input: { scores } }] : [];
        return [
          at("focus", { type: "card", title: { key: "allocate_title", values: { left, budget: pointBuy.budget } }, rows }),
          at("focus", { type: "choices", options: [...done, ...up, ...down] }),
        ];
      }
      if (words === null) return [at("ideas", { type: "choices", options: [{ label: { key: "nothing" }, call: "main@1/respond", input: { text: ctx.t("nothing") } }] })];
      const rows = [
        ...answers.map(({ title, option }) => ({ name: title, value: option.name })),
        ...attributes.map((a) => ({ name: a.name, value: attrValue(a, scores[a.id]!), share: (scores[a.id]! - a.min) / (a.max - a.min) })),
      ];
      return [{ place: "panel" as const, block: { type: "card" as const, title: { key: "title" }, text: words, rows } }];
    },
  });
