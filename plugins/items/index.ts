import { z } from "zod";
import { definePlugin, fail, view, type Block, type Ctx, type Text } from "#kernel";
import { facts } from "#contracts/facts";
import { itemEffectSchema, items, type ItemView } from "#contracts/items";

const itemSchema = z.strictObject({
  id: z.string().trim().min(1).max(60).optional(),
  name: z.string().trim().min(1),
  about: z.string().default("").describe("Short note shown next to the item"),
  count: z.int().min(1).default(1),
  slot: z.string().trim().min(1).max(40).optional().describe("Equipment slot, such as weapon or armor"),
  equipped: z.boolean().default(false).describe("Whether the player wears or wields this item at the start"),
  equippable: z.boolean().optional().describe("Whether this item can be equipped without naming a slot"),
  usable: z.boolean().default(false).describe("Whether this item can be consumed by using it"),
  price: z.int().min(1).max(1_000_000).optional().describe("Unit value of the item"),
  effects: itemEffectSchema.optional().describe("Game effects when equipped, carried or used"),
});
const heldSchema = itemSchema.extend({ id: z.string() });
type RawItem = z.input<typeof heldSchema>;
type Item = z.output<typeof heldSchema>;

const settings = z
  .strictObject({ start: z.array(itemSchema).default([]).describe("What the player carries when the game starts") })
  .refine(({ start }) => {
    const ids = start.flatMap((i) => (i.id ? [i.id] : []));
    return new Set(ids).size === ids.length;
  }, "two starting items have the same id")
  .refine(({ start }) => {
    const slots = start.flatMap((i) => (i.equipped && i.slot ? [i.slot.toLowerCase()] : []));
    return new Set(slots).size === slots.length;
  }, "two starting items are equipped in the same slot");

const state = {
  /** Null until something changes. */
  held: z.array(heldSchema).nullable().default(null),
};
type C = Ctx<{}, typeof state, typeof settings>;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isUsable = (item: Item) =>
  item.usable || item.effects?.heal !== undefined || item.effects?.change !== undefined || item.effects?.move !== undefined;
const isEquippable = (item: Item) =>
  Boolean(item.equippable || item.equipped || item.slot || item.effects?.damage !== undefined || item.effects?.armor !== undefined);
const hasFeature = (item: Item) =>
  Boolean(item.equipped || item.equippable || item.slot || isUsable(item) || item.price !== undefined || item.effects);
const normalize = (item: RawItem): Item => ({
  ...item,
  about: item.about ?? "",
  count: item.count ?? 1,
  equipped: Boolean(item.equipped),
  usable: Boolean(item.usable),
});
const held = async (ctx: C): Promise<Item[]> =>
  ((await ctx.state.get("held")) ?? ctx.settings.start.map((item, i) => ({ ...item, id: item.id ?? `item-${i + 1}` }))).map(normalize);

const toView = (item: Item): ItemView => ({
  id: item.id,
  name: item.name,
  about: item.about,
  count: item.count,
  ...(item.slot ? { slot: item.slot } : {}),
  equipped: item.equipped,
  usable: isUsable(item),
  ...(item.price !== undefined ? { price: item.price } : {}),
  ...(item.effects ? { effects: item.effects } : {}),
});

function line(ctx: C, item: Item, detailed = false): string {
  const tags: string[] = [];
  if (item.equipped) tags.push(item.slot ? ctx.t("tag_equipped_slot", { slot: item.slot }) : ctx.t("tag_equipped"));
  else if (detailed && item.slot) tags.push(ctx.t("tag_slot", { slot: item.slot }));
  if (detailed && isUsable(item)) tags.push(ctx.t("tag_usable"));
  return `${item.name}${item.count > 1 ? ` x${item.count}` : ""}${tags.length ? ` [${tags.join(", ")}]` : ""}${item.about ? ` (${item.about})` : ""}`;
}

const rowValue = (item: Item): Text =>
  item.slot && item.about ? { key: "detail", values: { head: item.slot, about: item.about } } : item.slot || item.about;

/** What the player carries: belongings, equipped gear and consumables. */
export default definePlugin({ id: "official.items", state, settings })
  .provide(items, {
    async list(_, ctx) {
      return (await held(ctx)).map(toView);
    },
    async gain({ name, about, count, slot, usable }, ctx) {
      const list = await held(ctx);
      const known = list.find((item) => item.id === name || same(item.name, name)); // Models sometimes give the id.
      const tpl = known ? undefined : ctx.settings.start.find((item) => item.id === name || same(item.name, name));
      const more: Item = {
        id: known?.id ?? ctx.id("item", (id) => list.some((item) => item.id === id)),
        name: known?.name ?? tpl?.name ?? name,
        about: known?.about || about || tpl?.about || "",
        count: (known?.count ?? 0) + count,
        equipped: known?.equipped ?? false,
        usable: known?.usable ?? usable ?? tpl?.usable ?? false,
        ...(known?.equippable ?? tpl?.equippable ? { equippable: true } : {}),
        ...((known?.slot ?? slot ?? tpl?.slot) ? { slot: known?.slot ?? slot ?? tpl?.slot } : {}),
        ...((known?.price ?? tpl?.price) !== undefined ? { price: known?.price ?? tpl?.price } : {}),
        ...((known?.effects ?? tpl?.effects) ? { effects: known?.effects ?? tpl?.effects } : {}),
      };
      await ctx.state.set("held", known ? list.map((item) => (item === known ? more : item)) : [...list, more]);
      await ctx.show({ type: "text", text: { key: "gained", values: { name: more.name, count } } });
      return null;
    },
    async lose({ id, count }, ctx) {
      const list = await held(ctx);
      const item = list.find((other) => other.id === id);
      if (!item) throw fail("not_found", `The player has no ${id}`);
      const left = Math.max(0, item.count - count);
      await ctx.state.set("held", list.flatMap((other) => (other !== item ? [other] : left > 0 ? [{ ...item, count: left }] : [])));
      await ctx.show({ type: "text", text: { key: "lost", values: { name: item.name, count: item.count - left } } });
      return null;
    },
    async equip({ id, slot: requestedSlot }, ctx) {
      const list = await held(ctx);
      const item = list.find((other) => other.id === id);
      if (!item) throw fail("not_found", `The player has no ${id}`);
      if (item.slot && requestedSlot && !same(item.slot, requestedSlot))
        throw fail("invalid_input", `${item.name} belongs in slot ${item.slot}`);
      const slot = item.slot ?? requestedSlot;
      if (item.equipped && (!requestedSlot || same(item.slot ?? "", requestedSlot)))
        throw fail("conflict", `${item.name} is already equipped`);
      const replaced = slot ? list.find((other) => other !== item && other.equipped && other.slot && same(other.slot, slot)) : undefined;
      await ctx.state.set(
        "held",
        list.map((other) =>
          other === item
            ? { ...other, equipped: true, equippable: true, ...(slot ? { slot } : {}) }
            : other === replaced
              ? { ...other, equipped: false, equippable: true }
              : other,
        ),
      );
      if (replaced) await ctx.show({ type: "text", text: { key: "unequipped", values: { name: replaced.name } } });
      await ctx.show({ type: "text", text: { key: "equipped", values: { name: item.name } } });
      return null;
    },
    async unequip({ id }, ctx) {
      const list = await held(ctx);
      const item = list.find((other) => other.id === id);
      if (!item) throw fail("not_found", `The player has no ${id}`);
      if (!item.equipped) throw fail("not_allowed", `${item.name} is not equipped`);
      await ctx.state.set("held", list.map((other) => (other === item ? { ...other, equipped: false, equippable: true } : other)));
      await ctx.show({ type: "text", text: { key: "unequipped", values: { name: item.name } } });
      return null;
    },
  })
  .provide(facts, {
    async tell(_, ctx) {
      const list = await held(ctx);
      return { items: ctx.t("carries", { list: list.map((item) => line(ctx, item)).join("; ") || ctx.t("nothing") }) };
    },
    async check(_, ctx) {
      const list = await held(ctx);
      return [ctx.t("list"), ...(list.length === 0 ? [ctx.t("nothing")] : list.map((item) => `- ${item.id}: ${line(ctx, item, true)}`))].join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const list = await held(ctx);
      if (list.length === 0) return [];
      const interactive = list.some(hasFeature);
      const row = (item: Item) => ({ name: { key: "item", values: { name: item.name, count: item.count } }, value: interactive ? rowValue(item) : item.about });
      if (!interactive) return [{ place: "panel" as const, block: { type: "card" as const, title: { key: "title" }, rows: list.map(row) } }];

      const blocks: { place: "panel"; block: Block }[] = [];
      const worn = list.filter((item) => item.equipped);
      const carried = list.filter((item) => !item.equipped);
      if (worn.length) blocks.push({ place: "panel", block: { type: "card", title: { key: "equipped_title" }, rows: worn.map(row) } });
      if (carried.length)
        blocks.push({ place: "panel", block: { type: "card", title: { key: worn.length ? "backpack_title" : "title" }, rows: carried.map(row) } });

      const options: Extract<Block, { type: "choices" }>["options"] = [];
      for (const item of list) {
        if (item.equipped) options.push({ label: { key: "action_unequip", values: { name: item.name } }, call: "items@1/unequip", input: { id: item.id } });
        else if (isEquippable(item)) options.push({ label: { key: "action_equip", values: { name: item.name } }, call: "items@1/equip", input: { id: item.id } });
      }
      if (options.length) blocks.push({ place: "panel", block: { type: "choices", options: options.slice(0, 100) } });
      return blocks;
    },
  });
