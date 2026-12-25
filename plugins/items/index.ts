import { z } from "zod";
import { definePlugin, every, fail, view, type Block, type Ctx, type Text } from "#kernel";
import { facts } from "#contracts/facts";
import { health } from "#contracts/health";
import { itemEffectSchema, items, parseDice, type ItemView } from "#contracts/items";
import { sheet } from "#contracts/sheet";
import { readValues, values } from "#contracts/values";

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
const shopItemSchema = itemSchema.omit({ equipped: true, count: true }).extend({
  price: z.int().min(1).max(1_000_000).describe("Unit price to buy this item"),
});
const currencySchema = z.union([
  z.strictObject({ value: z.string().trim().min(1), name: z.string().trim().min(1).optional() }),
  z.strictObject({ item: z.string().trim().min(1), name: z.string().trim().min(1).optional() }),
]);
type Currency = z.infer<typeof currencySchema>;
const heldSchema = itemSchema.extend({ id: z.string() });
type RawItem = z.input<typeof heldSchema>;
type Item = z.output<typeof heldSchema>;

const uniqueIds = (list: { id?: string }[]) => {
  const ids = list.flatMap((i) => (i.id ? [i.id] : []));
  return new Set(ids).size === ids.length;
};
const settings = z
  .strictObject({
    start: z.array(itemSchema).default([]).describe("What the player carries when the game starts"),
    currency: currencySchema.optional().describe("Money source for trading: a sheet value or a bag item"),
    shop: z.array(shopItemSchema).default([]).describe("Items available to buy in this world"),
  })
  .refine(({ start }) => uniqueIds(start), "two starting items have the same id")
  .refine(({ shop }) => uniqueIds(shop), "two shop items have the same id")
  .refine(({ start }) => {
    const slots = start.flatMap((i) => (i.equipped && i.slot ? [i.slot.toLowerCase()] : []));
    return new Set(slots).size === slots.length;
  }, "two starting items are equipped in the same slot");

const uses = { providers: every(values), sheet: every(sheet), health: every(health) };
const state = {
  /** Null until something changes. */
  held: z.array(heldSchema).nullable().default(null),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isUsable = (i: Item) =>
  i.usable || i.effects?.heal !== undefined || i.effects?.change !== undefined || i.effects?.move !== undefined;
const isEquippable = (i: Item) =>
  Boolean(i.equippable || i.equipped || i.slot || i.effects?.damage !== undefined || i.effects?.armor !== undefined);
const hasFeature = (i: Item) =>
  Boolean(i.equipped || i.equippable || i.slot || isUsable(i) || i.price !== undefined || i.effects);
const normalize = (i: RawItem): Item => ({
  ...i, about: i.about ?? "", count: i.count ?? 1, equipped: Boolean(i.equipped), usable: Boolean(i.usable),
});
const held = async (ctx: C): Promise<Item[]> =>
  ((await ctx.state.get("held")) ?? ctx.settings.start.map((i, idx) => ({ ...i, id: i.id ?? `item-${idx + 1}` }))).map(normalize);

async function findHeld(ctx: C, id: string) {
  const list = await held(ctx);
  const item = list.find((other) => other.id === id);
  if (!item) throw fail("not_found", `The player has no ${id}`);
  return { list, item };
}

const removeCount = (list: Item[], item: Item, count: number): Item[] =>
  list.flatMap((other) => (other !== item ? [other] : item.count > count ? [{ ...item, count: item.count - count }] : []));

function addItem(
  ctx: C,
  list: Item[],
  input: { name: string; about?: string; count: number; slot?: string; usable?: boolean; price?: number },
): { list: Item[]; item: Item } {
  const tpl =
    ctx.settings.shop.find((i) => i.id === input.name || same(i.name, input.name)) ??
    ctx.settings.start.find((i) => i.id === input.name || same(i.name, input.name));
  const known = list.find(
    (i) => i.id === input.name || same(i.name, input.name) || (tpl !== undefined && (i.id === tpl.id || same(i.name, tpl.name))),
  );
  const item: Item = {
    id: known?.id ?? ctx.id("item", (id) => list.some((other) => other.id === id)),
    name: known?.name ?? tpl?.name ?? input.name,
    about: known?.about || input.about || tpl?.about || "",
    count: (known?.count ?? 0) + input.count,
    equipped: known?.equipped ?? false,
    usable: known?.usable ?? input.usable ?? tpl?.usable ?? false,
    ...(known?.equippable ?? tpl?.equippable ? { equippable: true } : {}),
    ...((known?.slot ?? input.slot ?? tpl?.slot) ? { slot: known?.slot ?? input.slot ?? tpl?.slot } : {}),
    ...((known?.price ?? input.price ?? tpl?.price) !== undefined ? { price: known?.price ?? input.price ?? tpl?.price } : {}),
    ...((known?.effects ?? tpl?.effects) ? { effects: known?.effects ?? tpl?.effects } : {}),
  };
  return { list: known ? list.map((other) => (other === known ? item : other)) : [...list, item], item };
}

const isCurrencyItem = (currency: Currency | undefined, item: { id?: string; name: string }) =>
  Boolean(currency && "item" in currency && (item.id === currency.item || same(item.name, currency.item)));

function currencyName(ctx: C, list: Item[]): string | undefined {
  const cur = ctx.settings.currency;
  if (!cur) return undefined;
  if ("value" in cur) return cur.name;
  const found = list.find((i) => isCurrencyItem(cur, i)) ?? ctx.settings.start.find((i) => isCurrencyItem(cur, i));
  return cur.name ?? found?.name;
}

async function resolveCurrency(ctx: C, list: Item[], override?: string): Promise<Currency> {
  if (ctx.settings.currency) return ctx.settings.currency;
  if (!override) throw fail("not_allowed", "No currency is configured for trading");
  const matches = (i: { id?: string; name: string }) => i.id === override || same(i.name, override);
  if (list.some(matches) || ctx.settings.start.some(matches)) return { item: override };
  return typeof (await readValues(ctx.use.providers)).get(override) === "number" ? { value: override } : { item: override };
}

async function changeCurrencyValue(ctx: C, valueId: string, delta: number): Promise<void> {
  const sheetProvider = ctx.use.sheet[0];
  if (!sheetProvider) throw fail("unavailable", `No sheet plugin provides ${valueId}`);
  const before = (await readValues(ctx.use.providers)).get(valueId);
  if (typeof before !== "number") throw fail("unavailable", `No numeric currency value ${valueId}`);
  if (delta < 0 && before < -delta) throw fail("not_allowed", `Costs ${-delta}, only has ${before}`);
  await sheetProvider.change({ id: valueId, by: delta });
  // Sheet clamps at min, so confirm the full purchase price was actually deducted.
  if (delta < 0 && (await readValues(ctx.use.providers)).get(valueId) !== before + delta)
    throw fail("not_allowed", `Cannot spend ${-delta} of ${valueId}`);
}

const toView = (item: Item): ItemView => ({
  id: item.id, name: item.name, about: item.about, count: item.count,
  ...(item.slot ? { slot: item.slot } : {}), equipped: item.equipped, usable: isUsable(item),
  ...(item.price !== undefined ? { price: item.price } : {}), ...(item.effects ? { effects: item.effects } : {}),
});

function line(ctx: C, item: Item, detailed = false): string {
  const tags: string[] = [];
  if (item.equipped) tags.push(item.slot ? ctx.t("tag_equipped_slot", { slot: item.slot }) : ctx.t("tag_equipped"));
  else if (detailed && item.slot) tags.push(ctx.t("tag_slot", { slot: item.slot }));
  if (detailed && isUsable(item)) tags.push(ctx.t("tag_usable"));
  if (detailed && item.price !== undefined) tags.push(ctx.t("tag_price", { price: item.price }));
  return `${item.name}${item.count > 1 ? ` x${item.count}` : ""}${tags.length ? ` [${tags.join(", ")}]` : ""}${item.about ? ` (${item.about})` : ""}`;
}

const rowValue = (item: { slot?: string; about: string }): Text =>
  item.slot && item.about ? { key: "detail", values: { head: item.slot, about: item.about } } : item.slot || item.about;
const priced = (key: string, values: Record<string, string | number>, currency?: string): Text =>
  currency ? { key: `${key}_named`, values: { ...values, currency } } : { key, values };

function rollHeal(spec: number | string, random: () => number): number {
  if (typeof spec === "number") return spec;
  const parsed = parseDice(spec);
  if (!parsed) throw fail("invalid_input", `Invalid heal dice ${spec}`);
  let total = parsed.mod;
  for (let i = 0; i < parsed.count; i++) total += 1 + Math.floor(random() * parsed.sides);
  return Math.max(1, total);
}

/** What the player carries: belongings, equipped gear, consumables and trading. */
export default definePlugin({ id: "official.items", uses, state, settings })
  .provide(items, {
    list: async (_, ctx) => (await held(ctx)).map(toView),
    async gain(input, ctx) {
      const { list, item } = addItem(ctx, await held(ctx), input);
      await ctx.state.set("held", list);
      await ctx.show({ type: "text", text: { key: "gained", values: { name: item.name, count: input.count } } });
      return null;
    },
    async lose({ id, count }, ctx) {
      const { list, item } = await findHeld(ctx, id);
      const lost = Math.min(item.count, count);
      await ctx.state.set("held", removeCount(list, item, lost));
      await ctx.show({ type: "text", text: { key: "lost", values: { name: item.name, count: lost } } });
      return null;
    },
    async equip({ id, slot: requestedSlot }, ctx) {
      const { list, item } = await findHeld(ctx, id);
      if (isCurrencyItem(ctx.settings.currency, item)) throw fail("not_allowed", `${item.name} is currency`);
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
      const { list, item } = await findHeld(ctx, id);
      if (!item.equipped) throw fail("not_allowed", `${item.name} is not equipped`);
      await ctx.state.set("held", list.map((other) => (other === item ? { ...other, equipped: false, equippable: true } : other)));
      await ctx.show({ type: "text", text: { key: "unequipped", values: { name: item.name } } });
      return null;
    },
    async use({ id, count }, ctx) {
      const { list, item } = await findHeld(ctx, id);
      if (!isUsable(item)) throw fail("not_allowed", `${item.name} cannot be used`);
      if (item.count < count) throw fail("not_allowed", `Only ${item.count} of ${item.name} left`);

      let healed: number | undefined;
      if (item.effects?.heal !== undefined) {
        let total = 0;
        for (let i = 0; i < count; i++) total += rollHeal(item.effects.heal, ctx.random);
        const hp = await ctx.use.health[0]?.get(null);
        if (hp) {
          const nextHp = Math.min(hp.max, hp.now + total);
          healed = Math.max(0, nextHp - hp.now);
          await ctx.use.health[0]!.set({ now: nextHp });
        }
      }
      const sheetProvider = ctx.use.sheet[0];
      if (sheetProvider && item.effects?.change)
        for (const [valueId, by] of Object.entries(item.effects.change)) await sheetProvider.change({ id: valueId, by: by * count });
      if (sheetProvider && item.effects?.move)
        for (const [valueId, to] of Object.entries(item.effects.move)) await sheetProvider.move({ id: valueId, to });

      await ctx.state.set("held", removeCount(list, item, count));
      await ctx.show({
        type: "text",
        text: healed && healed > 0 ? { key: "used_healed", values: { name: item.name, count, healed } } : { key: "used", values: { name: item.name, count } },
      });
      return { name: item.name, ...(healed !== undefined ? { healed } : {}) };
    },
    async drop({ id, count }, ctx) {
      const { list, item } = await findHeld(ctx, id);
      if (item.count < count) throw fail("not_allowed", `Only ${item.count} of ${item.name} left`);
      await ctx.state.set("held", removeCount(list, item, count));
      await ctx.show({ type: "text", text: { key: "dropped", values: { name: item.name, count } } });
      return null;
    },
    async buy({ currency: override, ...input }, ctx) {
      const total = input.price * input.count;
      if (!Number.isSafeInteger(total) || total < 1) throw fail("invalid_input", "Price out of range");
      let list = await held(ctx);
      const currency = await resolveCurrency(ctx, list, override);
      if ("value" in currency) {
        await changeCurrencyValue(ctx, currency.value, -total);
      } else {
        const coin = list.find((other) => isCurrencyItem(currency, other));
        if (isCurrencyItem(currency, { id: input.name, name: input.name }) || (coin && same(coin.name, input.name)))
          throw fail("invalid_input", "Cannot buy currency with itself");
        const balance = coin?.count ?? 0;
        if (balance < total) throw fail("not_allowed", `Costs ${total}, only has ${balance}`);
        list = removeCount(list, coin!, total);
      }
      const added = addItem(ctx, list, input);
      await ctx.state.set("held", added.list);
      await ctx.show({ type: "text", text: { key: "bought", values: { name: added.item.name, count: input.count, cost: total } } });
      return null;
    },
    async sell({ id, price, count, currency: override }, ctx) {
      const { list, item } = await findHeld(ctx, id);
      if (item.count < count) throw fail("not_allowed", `Only ${item.count} of ${item.name} left`);
      const unitPrice = price ?? item.price;
      if (!unitPrice) throw fail("invalid_input", `No price for ${item.name}`);
      const total = unitPrice * count;
      if (!Number.isSafeInteger(total) || total < 1) throw fail("invalid_input", "Price out of range");
      const currency = await resolveCurrency(ctx, list, override);
      let next = removeCount(list, item, count);
      if ("value" in currency) {
        await changeCurrencyValue(ctx, currency.value, total);
      } else {
        if (isCurrencyItem(currency, item)) throw fail("invalid_input", "Cannot sell currency for itself");
        const coin = next.find((other) => isCurrencyItem(currency, other));
        if (coin) {
          next = next.map((other) => (other === coin ? { ...other, count: other.count + total } : other));
        } else {
          const tpl = ctx.settings.start.find((other) => isCurrencyItem(currency, other));
          const coinId = tpl?.id && !next.some((other) => other.id === tpl.id) ? tpl.id : ctx.id("item", (cid) => next.some((o) => o.id === cid));
          next = [...next, normalize({ id: coinId, name: currency.name ?? tpl?.name ?? currency.item, about: tpl?.about ?? "", count: total })];
        }
      }
      await ctx.state.set("held", next);
      await ctx.show({ type: "text", text: { key: "sold", values: { name: item.name, count, gain: total } } });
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
      const lines = [ctx.t("list"), ...(list.length === 0 ? [ctx.t("nothing")] : list.map((item) => `- ${item.id}: ${line(ctx, item, true)}`))];
      if (ctx.settings.currency) {
        const name = currencyName(ctx, list) ?? ("value" in ctx.settings.currency ? ctx.settings.currency.value : ctx.settings.currency.item);
        lines.push(ctx.t("currency_note", { name }));
      }
      if (ctx.settings.shop.length > 0)
        lines.push(ctx.t("shop_list"), ...ctx.settings.shop.map((g) => `- ${g.name} (${ctx.t("tag_price", { price: g.price })})${g.about ? `: ${g.about}` : ""}`));
      return lines.join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const list = await held(ctx);
      const { shop, currency } = ctx.settings;
      if (list.length === 0 && shop.length === 0) return [];
      const interactive = Boolean(currency || shop.length > 0 || list.some(hasFeature));
      const row = (item: Item) => ({ name: { key: "item", values: { name: item.name, count: item.count } }, value: interactive ? rowValue(item) : item.about });
      if (!interactive) return [{ place: "panel" as const, block: { type: "card" as const, title: { key: "title" }, rows: list.map(row) } }];

      const blocks: { place: "panel"; block: Block }[] = [];
      const worn = list.filter((item) => item.equipped);
      const carried = list.filter((item) => !item.equipped);
      if (worn.length) blocks.push({ place: "panel", block: { type: "card", title: { key: "equipped_title" }, rows: worn.map(row) } });
      if (carried.length)
        blocks.push({ place: "panel", block: { type: "card", title: { key: worn.length ? "backpack_title" : "title" }, rows: carried.map(row) } });

      const curLabel = currencyName(ctx, list);
      const options: Extract<Block, { type: "choices" }>["options"] = [];
      for (const item of list) {
        if (isCurrencyItem(currency, item)) continue;
        if (item.equipped) options.push({ label: { key: "action_unequip", values: { name: item.name } }, call: "items@1/unequip", input: { id: item.id } });
        else if (isEquippable(item)) options.push({ label: { key: "action_equip", values: { name: item.name } }, call: "items@1/equip", input: { id: item.id } });
        if (isUsable(item)) options.push({ label: { key: "action_use", values: { name: item.name } }, call: "items@1/use", input: { id: item.id, count: 1 } });
        if (currency && item.price !== undefined)
          options.push({ label: priced("action_sell", { name: item.name, price: item.price }, curLabel), call: "items@1/sell", input: { id: item.id, price: item.price, count: 1 } });
        options.push({ label: { key: "action_drop", values: { name: item.name } }, call: "items@1/drop", input: { id: item.id, count: 1 } });
      }
      if (options.length) blocks.push({ place: "panel", block: { type: "choices", options: options.slice(0, 100) } });

      if (shop.length > 0) {
        const shopRows = shop.map((g) => ({
          name: g.name,
          value: g.about ? priced("shop_row", { price: g.price, about: g.about }, curLabel) : priced("shop_price", { price: g.price }, curLabel),
        }));
        blocks.push({ place: "panel", block: { type: "card", title: { key: "shop_title" }, rows: shopRows } });
        blocks.push({
          place: "panel",
          block: {
            type: "choices",
            options: shop.slice(0, 100).map((g) => ({ label: priced("action_buy", { name: g.name, price: g.price }, curLabel), call: "items@1/buy", input: { name: g.name, price: g.price, count: 1 } })),
          },
        });
      }
      return blocks;
    },
  });
