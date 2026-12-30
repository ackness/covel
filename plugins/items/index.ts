import { z } from "zod";
import { definePlugin, every, fail, view, type Block, type BlockInput, type Ctx, type Text } from "#kernel";
import { activity, requireUnlocked } from "#contracts/activity";
import { after } from "#contracts/after";
import { clipText, MAX_CONTEXT } from "#contracts/agent";
import { character } from "#contracts/character";
import { facts } from "#contracts/facts";
import { health } from "#contracts/health";
import { itemEffectSchema, items, rollEffect, type ItemView } from "#contracts/items";
import { modifiers } from "#contracts/modifiers";
import { sheet } from "#contracts/sheet";
import { readValues, values } from "#contracts/values";
import { watch } from "#contracts/watch";

const itemSchema = z.strictObject({
  id: z.string().trim().min(1).max(60).optional(),
  name: z.string().trim().min(1),
  about: z.string().default("").describe("Short note shown next to the item"),
  count: z.int().min(1).default(1),
  slot: z.string().trim().min(1).max(40).optional().describe("Equipment slot, such as weapon or armor"),
  equipped: z.boolean().default(false).describe("Whether the player wears or wields this item at the start"),
  equippable: z.boolean().optional().describe("Whether this item can be equipped without naming a slot"),
  usable: z.boolean().default(false).describe("Whether this item can be consumed by using it"),
  droppable: z.boolean().default(true).describe("Whether the player can drop or sell this item"),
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

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const uniqueIds = (ids: string[]) => new Set(ids).size === ids.length;
const chunk = <T>(xs: T[], n = 100): T[][] => (xs.length <= n ? [xs] : Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n)));
const startIdAt = (item: { id?: string }, idx: number) => item.id ?? `item-${idx + 1}`;
const shopIdOf = (start: { id?: string; name: string }[], item: { id?: string; name: string }): string | undefined => {
  if (item.id) return item.id;
  const idx = start.findIndex((s) => same(s.name, item.name));
  return idx >= 0 ? startIdAt(start[idx]!, idx) : undefined;
};
const settings = z
  .strictObject({
    start: z.array(itemSchema).default([]).describe("What the player carries when the game starts"),
    currency: currencySchema.optional().describe("Money source for trading: a sheet value or a bag item"),
    shop: z.array(shopItemSchema).default([]).describe("Items available to buy in this world"),
    shopPlaces: z.array(z.string().trim().min(1)).default([]).describe("Optional scene place ids where the shop is open"),
  })
  .refine(({ start }) => uniqueIds(start.map(startIdAt)), "two starting items have the same id")
  .refine(({ start, shop }) => uniqueIds(shop.flatMap((i) => { const id = shopIdOf(start, i); return id ? [id] : []; })), "two shop items have the same id")
  .refine(({ start, shop }) => {
    const startNames = new Map(start.map((i, idx) => [startIdAt(i, idx), i.name]));
    return shop.every((i) => !i.id || !startNames.has(i.id) || same(startNames.get(i.id)!, i.name));
  }, "a shop item shares an id with a different starting item")
  .refine(({ start }) => {
    const slots = start.flatMap((i) => (i.equipped && i.slot ? [i.slot.toLowerCase()] : []));
    return new Set(slots).size === slots.length;
  }, "two starting items are equipped in the same slot");

const uses = { providers: every(values), sheet: every(sheet), health: every(health), character: every(character), activities: every(activity), watches: every(watch) };
/** Null until something changes. */
const state = { held: z.array(heldSchema).nullable().default(null), recent: z.array(z.string()).default([]) };
type C = Ctx<typeof uses, typeof state, typeof settings>;
const noteDirect = async (ctx: C, entry: string) => { if (ctx.caller === "player") await ctx.state.set("recent", [...(await ctx.state.get("recent")), entry].slice(-12)); };

const isUsable = (i: Item) => i.usable || !!(i.effects?.heal || i.effects?.change || i.effects?.move || i.effects?.clears);
const isEquippable = (i: Item) => Boolean(i.equippable || i.equipped || i.slot || i.effects?.damage !== undefined || i.effects?.armor !== undefined || i.effects?.check !== undefined);
const hasFeature = (i: Item) => Boolean(i.equipped || i.equippable || i.slot || isUsable(i) || i.price !== undefined || i.effects);
const normalize = (i: RawItem): Item => ({ ...i, about: i.about ?? "", count: i.count ?? 1, equipped: Boolean(i.equipped), usable: Boolean(i.usable), droppable: i.droppable !== false });
// Stored state is returned unparsed on read, so normalize keeps pre-C5 saves compatible; settings.start is already Zod-defaulted.
const held = async (ctx: C): Promise<Item[]> => (await ctx.state.get("held"))?.map(normalize) ?? ctx.settings.start.map((i, idx) => ({ ...i, id: startIdAt(i, idx) }));

const resolvedShopId = (ctx: C, item: { id?: string; name: string }) => shopIdOf(ctx.settings.start, item);

function findShopEntry(ctx: C, query: string) {
  const byId = ctx.settings.shop.find((i) => resolvedShopId(ctx, i) === query);
  if (byId) return byId;
  const byName = ctx.settings.shop.filter((i) => same(i.name, query));
  if (byName.length > 1) throw fail("conflict", `Ambiguous shop item: ${query}`);
  return byName[0];
}

async function shopOpen(ctx: C): Promise<boolean> {
  if (ctx.settings.shopPlaces.length === 0) return true;
  const place = (await readValues(ctx.use.providers)).get("place");
  return typeof place === "string" && ctx.settings.shopPlaces.some((p) => same(p, place));
}

async function playerGuard(ctx: C, needShop = false): Promise<void> {
  if (ctx.caller !== "player") return;
  await requireUnlocked(ctx.use.activities);
  if (needShop && !(await shopOpen(ctx))) throw fail("not_allowed", "No shop is available here");
}

function findTemplate(ctx: C, query: string, alt?: string) {
  const byId = (id?: string) => id !== undefined && (id === query || (alt !== undefined && id === alt));
  const byName = (name: string) => same(name, query) || (alt !== undefined && same(name, alt));
  const sHit = ctx.settings.shop.find((i) => byId(resolvedShopId(ctx, i)));
  if (sHit) return { tpl: sHit, preferredId: resolvedShopId(ctx, sHit) };
  const byStart = (idx: number) => (idx >= 0 ? { tpl: ctx.settings.start[idx]!, preferredId: startIdAt(ctx.settings.start[idx]!, idx) } : undefined);
  const startHit = byStart(ctx.settings.start.findIndex((i, idx) => byId(startIdAt(i, idx))));
  if (startHit) return startHit;
  const shopNames = ctx.settings.shop.filter((i) => byName(i.name));
  return shopNames.length === 1 ? { tpl: shopNames[0]!, preferredId: resolvedShopId(ctx, shopNames[0]!) } : byStart(ctx.settings.start.findIndex((i) => byName(i.name)));
}

const findHeldMatch = (list: Item[], query: string, found: ReturnType<typeof findTemplate>) =>
  found?.preferredId ? list.find((i) => i.id === found.preferredId) : list.find((i) => i.id === query || same(i.name, query) || (found !== undefined && same(i.name, found.tpl.name)));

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
  presetFound?: ReturnType<typeof findTemplate>,
): { list: Item[]; item: Item } {
  const found = presetFound ?? findTemplate(ctx, input.name);
  const known = findHeldMatch(list, input.name, found);
  const resolved = found ?? (known ? findTemplate(ctx, known.id, known.name) : undefined);
  const tpl = resolved?.tpl;
  const reuseId = resolved?.preferredId && !list.some((other) => other.id === resolved.preferredId) ? resolved.preferredId : undefined;
  const item: Item = {
    id: known?.id ?? reuseId ?? ctx.id("item", (id) => list.some((other) => other.id === id)),
    name: known?.name ?? tpl?.name ?? input.name,
    about: known?.about || input.about || tpl?.about || "",
    count: (known?.count ?? 0) + input.count,
    equipped: known?.equipped ?? false,
    usable: known?.usable ?? input.usable ?? tpl?.usable ?? false,
    droppable: known?.droppable ?? tpl?.droppable ?? true,
    ...(known?.equippable ?? tpl?.equippable ? { equippable: true } : {}),
    ...((known?.slot ?? input.slot ?? tpl?.slot) ? { slot: known?.slot ?? input.slot ?? tpl?.slot } : {}),
    ...((known?.price ?? tpl?.price ?? input.price) !== undefined ? { price: known?.price ?? tpl?.price ?? input.price } : {}),
    ...((known?.effects ?? tpl?.effects) ? { effects: known?.effects ?? tpl?.effects } : {}),
  };
  return { list: known ? list.map((other) => (other === known ? item : other)) : [...list, item], item };
}

function currencyItemId(ctx: C): string | undefined {
  const cur = ctx.settings.currency;
  if (!cur || !("item" in cur)) return undefined;
  if (ctx.settings.start.some((i, idx) => startIdAt(i, idx) === cur.item)) return cur.item;
  const byNameIdx = ctx.settings.start.findIndex((i) => same(i.name, cur.item));
  return byNameIdx >= 0 ? startIdAt(ctx.settings.start[byNameIdx]!, byNameIdx) : cur.item;
}

const isCurrencyItem = (ctx: C, item: { id?: string; name: string }) => {
  const targetId = currencyItemId(ctx);
  if (!targetId) return false;
  if (item.id !== undefined) return item.id === targetId;
  return same(item.name, (ctx.settings.currency as { item: string }).item);
};

function currencyName(ctx: C, list: Item[]): string | undefined {
  const cur = ctx.settings.currency;
  if (!cur) return undefined;
  if ("value" in cur) return cur.name;
  const targetId = currencyItemId(ctx);
  const found = list.find((i) => i.id === targetId) ?? ctx.settings.start.find((i, idx) => startIdAt(i, idx) === targetId);
  return cur.name ?? found?.name;
}

function resolveCurrency(ctx: C, override?: string): Currency {
  const cur = ctx.settings.currency;
  if (!cur) throw fail("not_allowed", "No currency is configured for trading");
  if (override !== undefined) {
    const key = "value" in cur ? cur.value : cur.item;
    if (!same(override, key) && (!cur.name || !same(override, cur.name)))
      throw fail("not_allowed", "Currency is not allowed for trading");
  }
  return cur;
}

async function changeCurrencyValue(ctx: C, valueId: string, delta: number): Promise<void> {
  const [vals, hiddenLists, writables] = await Promise.all([readValues(ctx.use.providers), Promise.all(ctx.use.sheet.map((s) => s.hidden(null))), Promise.all(ctx.use.sheet.map((s) => s.writable(null)))]);
  const ownerIdx = writables.findIndex((w) => w[valueId]?.kind === "number");
  const info = ownerIdx >= 0 ? writables[ownerIdx]![valueId] : undefined, before = vals.get(valueId);
  if (ownerIdx < 0 || info?.kind !== "number" || new Set(hiddenLists.flat()).has(valueId) || typeof before !== "number") throw fail("unavailable", "Currency is unavailable");
  if (delta < 0 && before < -delta) throw fail("not_allowed", `Costs ${-delta}, only has ${before}`);
  // Validate exact bounds against the owning sheet before changing so same-step rewards on the currency do not look like clamping.
  if (before + delta < info.min || before + delta > info.max) throw fail("not_allowed", delta < 0 ? `Cannot spend ${-delta} of ${valueId}` : `Cannot receive ${delta} of ${valueId}`);
  await ctx.use.sheet[ownerIdx]!.change({ id: valueId, by: delta });
}

function tradeTotal(name: string, knownPrice: number | undefined, price: number | undefined, count: number, verb: "costs" | "sells for") {
  if (knownPrice !== undefined && price !== undefined && price !== knownPrice) throw fail("invalid_input", `${name} ${verb} ${knownPrice}, not ${price}`);
  const unitPrice = knownPrice ?? price;
  if (!unitPrice) throw fail("invalid_input", `No price for ${name}`);
  const total = unitPrice * count;
  if (!Number.isSafeInteger(total) || total < 1) throw fail("invalid_input", "Price out of range");
  return { unitPrice, total };
}

function publicEffects(e: Item["effects"]): ItemView["effects"] {
  if (!e) return undefined;
  const clean: NonNullable<ItemView["effects"]> = { ...(e.damage !== undefined ? { damage: e.damage } : {}), ...(e.armor !== undefined ? { armor: e.armor } : {}), ...(e.check !== undefined ? { check: e.check } : {}), ...(e.heal !== undefined ? { heal: e.heal } : {}) };
  return Object.keys(clean).length > 0 ? clean : undefined;
}

const toView = (item: Item): ItemView => {
  const effects = publicEffects(item.effects);
  return {
    id: item.id, name: item.name, about: item.about, count: item.count,
    ...(item.slot ? { slot: item.slot } : {}), equipped: item.equipped, usable: isUsable(item),
    ...(item.price !== undefined ? { price: item.price } : {}), ...(effects ? { effects } : {}),
  };
};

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

/** What the player carries: belongings, equipped gear, consumables and trading. */
export default definePlugin({ id: "official.items", uses, state, settings })
  .provide(modifiers, {
    async forCheck({ kind }, ctx) {
      if (!kind) return [];
      const attrs = (await ctx.use.character[0]?.attributes(null)) ?? [];
      const matched = attrs.find((a) => same(a.id, kind) || a.kinds.some((k) => same(k, kind)));
      return (await held(ctx)).flatMap((item) => {
        const c = item.equipped ? item.effects?.check : undefined;
        if (!c || (!same(c.attribute, kind) && (!matched || !same(c.attribute, matched.id)))) return [];
        return [{ itemId: item.id, reason: `${item.name} (${c.modifier >= 0 ? `+${c.modifier}` : c.modifier})`, bonus: c.modifier }];
      });
    },
  })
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
      await playerGuard(ctx);
      const { list, item } = await findHeld(ctx, id);
      if (isCurrencyItem(ctx, item)) throw fail("not_allowed", `${item.name} is currency`);
      if (ctx.caller === "player" && !isEquippable(item)) throw fail("not_allowed", `${item.name} cannot be equipped`);
      if (item.slot && requestedSlot && !same(item.slot, requestedSlot))
        throw fail("invalid_input", `${item.name} belongs in slot ${item.slot}`);
      const slot = item.slot ?? requestedSlot;
      if (item.equipped && (!requestedSlot || same(item.slot ?? "", requestedSlot)))
        throw fail("conflict", `${item.name} is already equipped`);
      const replaced = slot ? list.find((other) => other !== item && other.equipped && other.slot && same(other.slot, slot)) : undefined;
      await ctx.state.set("held", list.map((o) => o === item ? { ...o, equipped: true, equippable: true, ...(slot ? { slot } : {}) } : o === replaced ? { ...o, equipped: false, equippable: true } : o));
      if (replaced) await ctx.show({ type: "text", text: { key: "unequipped", values: { name: replaced.name } } });
      await ctx.show({ type: "text", text: { key: "equipped", values: { name: item.name } } });
      return null;
    },
    async unequip({ id }, ctx) {
      await playerGuard(ctx);
      const { list, item } = await findHeld(ctx, id);
      if (!item.equipped) throw fail("not_allowed", `${item.name} is not equipped`);
      await ctx.state.set("held", list.map((other) => (other === item ? { ...other, equipped: false, equippable: true } : other)));
      await ctx.show({ type: "text", text: { key: "unequipped", values: { name: item.name } } });
      return null;
    },
    async use({ id, count }, ctx) {
      await playerGuard(ctx);
      const { list, item } = await findHeld(ctx, id);
      if (!isUsable(item)) throw fail("not_allowed", `${item.name} cannot be used`);
      if (item.count < count) throw fail("not_allowed", `Only ${item.count} of ${item.name} left`);
      const needsHeal = item.effects?.heal !== undefined;
      const watchSvc = ctx.use.watches[0], clears = item.effects?.clears;
      if (clears && !watchSvc) throw fail("unavailable", "No ongoing state provider");
      const cured = clears ? (await watchSvc!.list({ target: "player" })).filter(r => clears.includes(r.id)) : [];
      const needsSheet = Boolean((item.effects?.change && Object.keys(item.effects.change).length > 0) || (item.effects?.move && Object.keys(item.effects.move).length > 0));
      const healthProvider = ctx.use.health[0], sheetProvider = ctx.use.sheet[0];
      const hp = needsHeal && healthProvider ? await healthProvider.get(null) : null;
      if (needsHeal && !hp) throw fail("unavailable", "No health value is available to heal");
      if (!needsSheet && !cured.length && (clears || (ctx.caller === "player" && needsHeal)) && (!hp || hp.now >= hp.max))
        throw fail("not_allowed", "Nothing to restore");
      if (needsSheet && !sheetProvider) throw fail("unavailable", "No sheet plugin is available for item effects");
      let healed: number | undefined, nextHp: number | undefined;
      if (needsHeal && hp) {
        let total = 0;
        for (let i = 0; i < count; i++) total += rollEffect(item.effects!.heal!, ctx.random);
        nextHp = Math.min(hp.max, hp.now + total);
        healed = Math.max(0, nextHp - hp.now);
      }
      // Deduct before calling health/sheet so same-step quest rewards added via items@1/gain are preserved.
      await ctx.state.set("held", removeCount(list, item, count));
      if (nextHp !== undefined) await healthProvider!.set({ now: nextHp });
      if (sheetProvider && item.effects?.change) for (const [valueId, by] of Object.entries(item.effects.change)) await sheetProvider.change({ id: valueId, by: by * count });
      if (sheetProvider && item.effects?.move) for (const [valueId, to] of Object.entries(item.effects.move)) await sheetProvider.move({ id: valueId, to });
      await ctx.show({ type: "text", text: healed && healed > 0 ? { key: "used_healed", values: { name: item.name, count, healed } } : { key: "used", values: { name: item.name, count } } });
      // Apply the actual consumption before any later tool in this passage rolls dice.
      for (const { id } of cured) await watchSvc!.resolve({ id, outcome: "cleared", reason: clipText(item.name, 240) });
      if (!clears && watchSvc && (await watchSvc.autoReview(null))) {
        const extra = [item.id, item.name].filter(s => s.length <= 80);
        const about = clipText(item.about.trim(), 240) || "-";
        const context = clipText(
          healed && healed > 0
            ? ctx.t("watch_used_healed", { count, name: clipText(item.name, 80), about, healed })
            : ctx.t("watch_used", { count, name: clipText(item.name, 80), about }),
          MAX_CONTEXT,
        );
        await watchSvc.review({ context, auto: true, scope: "player", extra });
      }
      await noteDirect(ctx, `used ${item.name} x${count}`);
      return { name: item.name, ...(healed !== undefined ? { healed } : {}) };
    },
    async drop({ id, count }, ctx) {
      await playerGuard(ctx);
      const { list, item } = await findHeld(ctx, id);
      if (isCurrencyItem(ctx, item)) throw fail("not_allowed", `${item.name} is currency`);
      if (!item.droppable) throw fail("not_allowed", `${item.name} cannot be dropped`);
      if (item.count < count) throw fail("not_allowed", `Only ${item.count} of ${item.name} left`);
      await ctx.state.set("held", removeCount(list, item, count));
      await ctx.show({ type: "text", text: { key: "dropped", values: { name: item.name, count } } });
      await noteDirect(ctx, `dropped ${item.name} x${count}`);
      return null;
    },
    async buy({ currency: override, price, ...input }, ctx) {
      await playerGuard(ctx, true);
      let list = await held(ctx);
      const currency = resolveCurrency(ctx, override);
      const shopEntry = findShopEntry(ctx, input.name);
      if (ctx.caller === "player" && !shopEntry) throw fail("not_found", `${input.name} is not sold here`);
      const buyInput = ctx.caller === "player" && shopEntry
        ? { name: shopEntry.name, about: shopEntry.about, count: input.count, ...(shopEntry.slot ? { slot: shopEntry.slot } : {}), usable: shopEntry.usable }
        : input;
      const found = shopEntry ? { tpl: shopEntry, preferredId: resolvedShopId(ctx, shopEntry) } : findTemplate(ctx, buyInput.name);
      const known = findHeldMatch(list, buyInput.name, found);
      const resolved = found ?? (known ? findTemplate(ctx, known.id, known.name) : undefined);
      const { unitPrice, total } = tradeTotal((resolved?.tpl ?? known)?.name ?? buyInput.name, resolved?.tpl.price ?? known?.price, price, buyInput.count, "costs");
      if ("value" in currency) {
        await changeCurrencyValue(ctx, currency.value, -total);
        // Re-read inventory after sheet callbacks so any same-step quest reward stays in the bag.
        list = await held(ctx);
      } else {
        const coinId = currencyItemId(ctx)!, coin = list.find((o) => o.id === coinId);
        const targetId = known?.id ?? resolved?.preferredId;
        if (targetId === coinId || (!known && !resolved && isCurrencyItem(ctx, { name: buyInput.name }))) throw fail("invalid_input", "Cannot buy currency with itself");
        const balance = coin?.count ?? 0;
        if (balance < total) throw fail("not_allowed", `Costs ${total}, only has ${balance}`);
        list = removeCount(list, coin!, total);
      }
      const added = addItem(ctx, list, { ...buyInput, price: unitPrice }, found);
      await ctx.state.set("held", added.list);
      await ctx.show({ type: "text", text: { key: "bought", values: { name: added.item.name, count: buyInput.count, cost: total } } });
      await noteDirect(ctx, `bought ${added.item.name} x${buyInput.count} (-${total})`);
      return null;
    },
    async sell({ id, price, count, currency: override }, ctx) {
      await playerGuard(ctx, true);
      const { list, item } = await findHeld(ctx, id);
      if (ctx.caller === "player" && !item.droppable) throw fail("not_allowed", `${item.name} cannot be sold`);
      if (item.count < count) throw fail("not_allowed", `Only ${item.count} of ${item.name} left`);
      const currency = resolveCurrency(ctx, override);
      const knownPrice = item.price ?? findTemplate(ctx, item.id, item.name)?.tpl.price;
      if (ctx.caller === "player" && knownPrice === undefined) throw fail("not_allowed", `${item.name} has no sell price`);
      const { total } = tradeTotal(item.name, knownPrice, price, count, "sells for");
      let next = removeCount(list, item, count);
      if ("value" in currency) {
        await ctx.state.set("held", next);
        await changeCurrencyValue(ctx, currency.value, total);
      } else {
        const coinId = currencyItemId(ctx)!;
        if (item.id === coinId) throw fail("invalid_input", "Cannot sell currency for itself");
        const coin = next.find((o) => o.id === coinId);
        if (coin) next = next.map((o) => (o === coin ? { ...o, count: o.count + total } : o));
        else {
          const tpl = ctx.settings.start.find((o, idx) => startIdAt(o, idx) === coinId);
          const idOut = !next.some((o) => o.id === coinId) ? coinId : ctx.id("item", (cid) => next.some((o) => o.id === cid));
          next = [...next, normalize({ id: idOut, name: currency.name ?? tpl?.name ?? currency.item, about: tpl?.about ?? "", count: total })];
        }
        await ctx.state.set("held", next);
      }
      await ctx.show({ type: "text", text: { key: "sold", values: { name: item.name, count, gain: total } } });
      await noteDirect(ctx, `sold ${item.name} x${count} (+${total})`);
      return null;
    },
  })
  .provide(facts, {
    async tell(_, ctx) {
      const list = await held(ctx);
      const out: Record<string, string> = {
        items: ctx.t("carries", { list: list.map((item) => line(ctx, item)).join("; ") || ctx.t("nothing") }),
      };
      if (ctx.settings.shop.length > 0 && await shopOpen(ctx)) {
        const cur = currencyName(ctx, list);
        const goods = ctx.settings.shop
          .map((g) => `${g.name} (${cur ? ctx.t("shop_price_named", { price: g.price, currency: cur }) : ctx.t("shop_price", { price: g.price })})`)
          .join("; ");
        out["items/shop"] = ctx.t("shop_tell", { list: goods });
      }
      return out;
    },
    async check(_, ctx) {
      const list = await held(ctx);
      const lines = [ctx.t("list"), ...(list.length === 0 ? [ctx.t("nothing")] : list.map((item) => `- ${item.id}: ${line(ctx, item, true)}`))];
      if (ctx.settings.currency) {
        const name = currencyName(ctx, list) ?? ("value" in ctx.settings.currency ? ctx.settings.currency.value : ctx.settings.currency.item);
        lines.push(ctx.t("currency_note", { name }));
      } else lines.push(ctx.t("no_trading"));
      if (ctx.settings.shop.length > 0 && (await shopOpen(ctx)))
        lines.push(ctx.t("shop_list"), ...ctx.settings.shop.map((g) => `- ${g.name} (${ctx.t("tag_price", { price: g.price })})${g.about ? `: ${g.about}` : ""}`));
      const recent = await ctx.state.get("recent");
      if (recent.length) lines.push(ctx.t("recent_player_actions"), ...recent.map((e) => `- ${e}`));
      return lines.join("\n");
    },
  })
  .provide(after, {
    async after(_, ctx) {
      if ((await ctx.state.get("recent")).length) await ctx.state.set("recent", []);
      return null;
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const list = await held(ctx);
      const { shop, currency } = ctx.settings;
      if (list.length === 0 && shop.length === 0) return [];
      const interactive = Boolean(currency || shop.length > 0 || list.some(hasFeature));
      const row = (item: Item) => ({ name: { key: "item", values: { name: item.name, count: item.count } }, value: interactive ? rowValue(item) : item.about });
      const cards = (key: string, rows: { name: Text; value: Text }[]) =>
        chunk(rows).map((part) => ({ place: "panel" as const, block: { type: "card" as const, title: { key }, rows: part } }));
      if (!interactive) return cards("title", list.map(row));

      const blocks: { place: "panel"; block: BlockInput }[] = [];
      const worn = list.filter((item) => item.equipped);
      const carried = list.filter((item) => !item.equipped);
      if (worn.length) blocks.push(...cards("equipped_title", worn.map(row)));
      if (carried.length) blocks.push(...cards(worn.length ? "backpack_title" : "title", carried.map(row)));

      const curLabel = currencyName(ctx, list);
      const canShop = await shopOpen(ctx);
      const options: Extract<Block, { type: "choices" }>["options"] = [];
      const usableList: Item[] = [], sellList: Item[] = [], dropList: Item[] = [];
      for (const item of list) {
        if (isCurrencyItem(ctx, item)) continue;
        if (item.equipped) options.push({ label: { key: "action_unequip", values: { name: item.name } }, call: "items@1/unequip", input: { id: item.id } });
        else if (isEquippable(item)) options.push({ label: { key: "action_equip", values: { name: item.name } }, call: "items@1/equip", input: { id: item.id } });
        if (isUsable(item)) usableList.push(item);
        if (canShop && currency && item.price !== undefined && item.droppable) sellList.push(item);
        if (item.droppable) dropList.push(item);
      }
      if (options.length) blocks.push(...chunk(options).map((part) => ({ place: "panel" as const, block: { type: "choices" as const, options: part } })));
      const qtyForms = (call: string, submitKey: string, fieldName: "id" | "name", opts: { value: string; label: Text }[], max: number) =>
        chunk(opts).map((part) => ({
          place: "panel" as const,
          block: {
            type: "form" as const, inline: true, call, submit: { key: submitKey },
            fields: [
              { kind: "select" as const, name: fieldName, label: { key: "field_item" }, value: part[0]!.value, options: part },
              { kind: "number" as const, name: "count", label: { key: "field_count" }, value: 1, min: 1, max },
            ],
          },
        }));
      const itemOpt = (i: Item) => ({ value: i.id, label: { key: "item", values: { name: i.name, count: i.count } } });
      const maxQty = (xs: Item[]) => Math.min(9999, Math.max(...xs.map((i) => i.count)));
      if (usableList.length) blocks.push(...qtyForms("items@1/use", "use", "id", usableList.map(itemOpt), maxQty(usableList)));
      if (sellList.length) blocks.push(...qtyForms("items@1/sell", "sell", "id", sellList.map((i) => ({ value: i.id, label: priced("sell_option", { name: i.name, count: i.count, price: i.price! }, curLabel) })), maxQty(sellList)));
      if (dropList.length) blocks.push(...qtyForms("items@1/drop", "drop", "id", dropList.map(itemOpt), maxQty(dropList)));
      if (shop.length > 0 && canShop) {
        blocks.push(...cards("shop_title", shop.map((g) => ({ name: g.name, value: g.about ? priced("shop_row", { price: g.price, about: g.about }, curLabel) : priced("shop_price", { price: g.price }, curLabel) }))));
        if (currency) blocks.push(...qtyForms("items@1/buy", "buy", "name", shop.map((g) => ({ value: resolvedShopId(ctx, g) ?? g.name, label: priced("buy_option", { name: g.name, price: g.price }, curLabel) })), 99));
      }
      return blocks;
    },
  });
