import { z } from "zod";
import { definePlugin, fail, view, type Ctx } from "#kernel";
import { facts } from "#contracts/facts";
import { items } from "#contracts/items";

const itemSchema = z.strictObject({ name: z.string().trim().min(1), about: z.string().default("").describe("Short note shown next to the item"), count: z.int().min(1).default(1) });
const heldSchema = itemSchema.extend({ id: z.string() });
type Item = z.infer<typeof heldSchema>;
const settings = z.strictObject({ start: z.array(itemSchema).default([]).describe("What the player carries when the game starts") });

const state = {
  /** Null until something changes. */
  held: z.array(heldSchema).nullable().default(null),
  /** The list as the narrator knows it. */
  told: z.string().default(""),
};
type C = Ctx<{}, typeof state, typeof settings>;

const held = async (ctx: C): Promise<Item[]> => (await ctx.state.get("held")) ?? ctx.settings.start.map((item, i) => ({ id: `item-${i + 1}`, ...item }));
const line = ({ name, about, count }: Item) => `${name}${count > 1 ? ` x${count}` : ""}${about ? ` (${about})` : ""}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** What the player carries, money included. Using something is part of the story, so there is no button for it. */
export const itemsPlugin = definePlugin({ id: "official.items", state, settings })
  .provide(items, {
    async gain({ name, about, count }, ctx) {
      const list = await held(ctx);
      const known = list.find((item) => item.id === name || same(item.name, name)); // Models sometimes give the id.
      const more = { id: known?.id ?? ctx.id("item", (id) => list.some((item) => item.id === id)), name: known?.name ?? name, about: known?.about || about, count: (known?.count ?? 0) + count };
      await ctx.state.set("held", known ? list.map((item) => (item === known ? more : item)) : [...list, more]);
      await ctx.show({ type: "text", text: { key: "gained", values: { name: more.name, count } } });
      return null;
    },
    async lose({ id, count }, ctx) {
      const list = await held(ctx);
      const item = list.find((item) => item.id === id);
      if (!item) throw fail("not_found", `The player has no ${id}`);
      const left = Math.max(0, item.count - count);
      await ctx.state.set("held", list.flatMap((other) => (other !== item ? [other] : left > 0 ? [{ ...item, count: left }] : [])));
      await ctx.show({ type: "text", text: { key: "lost", values: { name: item.name, count: item.count - left } } });
      return null;
    },
  })
  .provide(facts, {
    async tell(_, ctx) {
      const list = await held(ctx);
      const now = list.length === 0 ? "" : list.map(line).join("; ");
      if (now === (await ctx.state.get("told"))) return "";
      await ctx.state.set("told", now);
      return ctx.t("carries", { list: now || ctx.t("nothing") });
    },
    async check(_, ctx) {
      const list = await held(ctx);
      return [ctx.t("list"), ...(list.length === 0 ? [ctx.t("nothing")] : list.map((item) => `- ${item.id}: ${line(item)}`))].join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const list = await held(ctx);
      if (list.length === 0) return [];
      const rows = list.map(({ name, about, count }) => ({ name: { key: "item", values: { name, count } }, value: about }));
      return [{ place: "panel" as const, block: { type: "card" as const, title: { key: "title" }, rows } }];
    },
  });
