import {
  compareText,
  shortIdBatch,
  ToolError,
} from "@covel/plugin-handlers-utils";
import {
  inventoryLabels,
  newInventoryNames,
  planInventoryChanges,
} from "./update-inventory.js";
import { claimProseLosses, PROSE_LOSSES_NAMESPACE } from "./prose-losses.js";

const DAMAGE = /^\d*d\d+([+-]\d+)?$/i;

/**
 * The `effects` of an item as the bag reports them: only the well-formed
 * ones of the items schema, a check modifier (`effects.check`), a weapon's
 * damage dice (`effects.damage`) and an armour bonus (`effects.armor`).
 */
function effectsOf(item) {
  const effects = {};
  const check = item.effects?.check;
  if (
    typeof check?.attribute === "string" &&
    check.attribute.trim() &&
    Number.isInteger(check.modifier) &&
    check.modifier !== 0
  )
    effects.check = {
      attribute: check.attribute.trim(),
      modifier: check.modifier,
    };
  const damage = item.effects?.damage;
  if (typeof damage === "string" && DAMAGE.test(damage.trim()))
    effects.damage = damage.trim();
  const armor = item.effects?.armor;
  if (Number.isInteger(armor) && armor > 0) effects.armor = armor;
  const heal = item.effects?.heal;
  if (typeof heal === "string" && DAMAGE.test(heal.trim()))
    effects.heal = heal.trim();
  return Object.keys(effects).length > 0 ? { effects } : {};
}

export async function bag({ query, offset = 0 }, ctx) {
  const needle = query?.toLowerCase();
  const items = (await ctx.pluginData.list("items"))
    .map(({ value }) => value)
    .filter(
      (item) =>
        item &&
        typeof item.name === "string" &&
        item.removed !== true &&
        item.quantity > 0,
    )
    .map((item) => ({
      name: item.name,
      quantity: item.quantity,
      equipped: item.equipped === true,
      tags: Array.isArray(item.tags) ? item.tags : [],
      ...(typeof item.description === "string"
        ? { description: item.description }
        : {}),
      ...effectsOf(item),
    }))
    .filter(
      (item) =>
        !needle ||
        [item.name, ...item.tags].some((text) =>
          text.toLowerCase().includes(needle),
        ),
    )
    .sort(
      (a, b) =>
        Number(b.equipped) - Number(a.equipped) || compareText(a.name, b.name),
    );
  return { items: items.slice(offset, offset + 50), total: items.length };
}

/** Validate the whole exchange before the writer receives its first change. */
function checkHoldings(changes, items) {
  const view = new Map(items.map(({ key, value }) => [key, value]));
  const keys = new Map(
    items
      .filter(({ value }) => typeof value?.name === "string")
      .map(({ key, value }) => [value.name.toLowerCase(), key]),
  );
  for (const change of changes) {
    const lower = change.name.toLowerCase();
    const key =
      keys.get(lower) ?? (view.has(change.name) ? change.name : lower);
    const item = view.get(key);
    const held =
      item?.removed !== true && typeof item?.quantity === "number"
        ? Math.max(0, item.quantity)
        : 0;
    const amount = change.quantity ?? 1;
    if (change.op === "remove" && held < amount) {
      throw new ToolError(
        "refused",
        `${change.name}: holds ${held}, needs ${amount}`,
      );
    }
    if ((change.op === "equip" || change.op === "unequip") && held <= 0) {
      throw new ToolError("refused", `${change.name} is not in the bag`);
    }
    if (change.op === "add" || change.op === "remove") {
      view.set(key, {
        ...item,
        name: item?.name ?? change.name,
        quantity: held + (change.op === "add" ? amount : -amount),
        removed: false,
      });
      keys.set(lower, key);
    }
  }
}

export async function change({ changes: requested }, ctx) {
  const { changes, settled } = await settleRetriedLosses(
    requested.map(({ item, ...rest }) => ({ ...rest, name: item })),
    ctx,
  );
  const items = await ctx.pluginData.list("items");
  checkHoldings(changes, items);
  const previous = await ctx.pluginData.get("message", ctx.turnId);
  const names = newInventoryNames(changes, items);
  const ids = shortIdBatch("item", names, ctx.sessionId, ctx.random);
  const plan = planInventoryChanges(changes, {
    items,
    previousMessage: previous,
    now: new Date().toISOString(),
    newIds: new Map(
      names.map((name, index) => [name.toLowerCase(), ids[index]]),
    ),
    labels: inventoryLabels(ctx),
  });
  for (const [key, ops] of plan.opsByKey) {
    await ctx.pluginData.update(
      "items",
      key,
      ops.map((op) => {
        // Service removals must still fit the latest holdings at commit.
        if (op.op !== "inc" || op.by >= 0) return op;
        const { onBound: _onBound, ...rejecting } = op;
        return rejecting;
      }),
    );
  }
  if (plan.messageChanges.length) {
    await ctx.pluginData.set("message", ctx.turnId, {
      ...previous,
      turnId: ctx.turnId,
      changes: plan.mergedMessageChanges,
    });
  }
  return {
    results: [
      ...plan.summary.results.map(({ op, name, status, quantity }) => ({
        op,
        item: name,
        status,
        ...(quantity !== undefined ? { quantity } : {}),
      })),
      // Already taken from the bag by this turn's ledger.
      ...settled.map(({ op, name }) => ({ op, item: name, status: "skipped" })),
    ],
  };
}

/**
 * In a retry of an earlier turn, a removal the ledger of that turn already
 * took from the prose is not taken again: claim it from the turn's credit.
 * The claim commits with this operation and must still fit the credit at
 * commit, so each unit is claimed at most once.
 */
async function settleRetriedLosses(changes, ctx) {
  if (!ctx.sourceTurnId) return { changes, settled: [] };
  const settlement = await claimProseLosses(ctx.sourceTurnId, changes, (key) =>
    ctx.pluginData.get(PROSE_LOSSES_NAMESPACE, key),
  );
  for (const { key, by } of settlement.claims)
    await ctx.pluginData.update(PROSE_LOSSES_NAMESPACE, key, [
      { op: "inc", by, min: 0 },
    ]);
  return settlement;
}
