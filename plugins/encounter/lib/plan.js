import {
  actingCharacterOf,
  resolveI18nText,
} from "@covel/plugin-handlers-utils";
import {
  abilityModifier,
  FOES_NAMESPACE,
  meanDamage,
  parseDamage,
  readFoe,
  readRules,
  rollRound,
  RULES_NAMESPACE,
  STATE_KEY,
  STATE_NAMESPACE,
} from "./rules.js";

const BAG_CONTRACT = "inventory.bag@2";

async function list(ctx, namespace) {
  if (!ctx.pluginData?.list) return [];
  return (await ctx.pluginData.list(namespace)).map(({ value }) => value);
}

/**
 * What the player character has equipped, from the single provider of
 * `inventory.bag@2`; empty without one. Equipped items come first in the
 * bag, so the first page holds them.
 */
async function equippedItems(ctx) {
  try {
    if (!ctx.services) return [];
    const providers = await ctx.services.discover(BAG_CONTRACT);
    if (providers.length !== 1) return [];
    const answer = await ctx.services.call(
      { ...providers[0], input: {} },
      { signal: ctx.signal },
    );
    return (Array.isArray(answer?.items) ? answer.items : []).filter(
      (item) => item?.equipped === true && item.quantity > 0,
    );
  } catch {
    ctx.signal?.throwIfAborted();
    return [];
  }
}

function numberOf(fields, attribute) {
  const value = fields?.[attribute.id];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : attribute.defaultValue;
}

/**
 * The player character as a fighter: hit points, armour class, an attack for
 * each attack attribute, and the damage of the best equipped weapon (or the
 * rules' unarmed damage). Null without a player character or a numeric hit
 * point attribute with a maximum.
 */
export async function fighterOf(ctx, rules) {
  const world = ctx.world;
  const player = actingCharacterOf(
    ctx.playerActions ?? [],
    world?.characters ?? [],
    world?.seats ?? [],
  );
  const attributes = Array.isArray(world?.characterSchema?.attributes)
    ? world.characterSchema.attributes
    : [];
  const hpAttribute = attributes.find(
    (attribute) => attribute.id === rules.hp && attribute.type === "number",
  );
  if (!player || !hpAttribute || typeof hpAttribute.max !== "number")
    return null;
  const fields =
    player.fields && typeof player.fields === "object" ? player.fields : {};
  const hp = Math.max(
    0,
    Math.min(hpAttribute.max, numberOf(fields, hpAttribute) ?? hpAttribute.max),
  );
  const byId = new Map(
    attributes.map((attribute) => [attribute.id, attribute]),
  );
  const ids =
    rules.attackAttributes ??
    attributes
      .filter((attribute) => attribute.category === "abilities")
      .map((attribute) => attribute.id);
  const attacks = ids.flatMap((id) => {
    const attribute = byId.get(id);
    if (attribute?.type !== "number") return [];
    const modifier = abilityModifier(rules, numberOf(fields, attribute));
    return [
      {
        id,
        label: resolveI18nText(attribute.name, ctx.locale) ?? id,
        modifier,
        bonus: modifier + rules.proficiency,
      },
    ];
  });
  const items = await equippedItems(ctx);
  let weapon;
  for (const item of items) {
    const spec = parseDamage(item.effects?.damage);
    if (spec && (!weapon || meanDamage(spec) > meanDamage(weapon.spec)))
      weapon = { name: item.name, damage: item.effects.damage, spec };
  }
  let armor;
  for (const item of items)
    if (
      Number.isSafeInteger(item.effects?.armor) &&
      item.effects.armor > (armor?.bonus ?? 0)
    )
      armor = { name: item.name, bonus: item.effects.armor };
  const armorAttribute = rules.armorAttribute && byId.get(rules.armorAttribute);
  return {
    id: player.id,
    name: player.name,
    version: player.version,
    hpAttribute: hpAttribute.id,
    hp,
    maxHp: hpAttribute.max,
    armorClass:
      rules.armorClass +
      (armorAttribute?.type === "number"
        ? abilityModifier(rules, numberOf(fields, armorAttribute))
        : 0) +
      (armor?.bonus ?? 0),
    ...(armor ? { armor: armor.name } : {}),
    attacks,
    damage: weapon?.damage ?? rules.unarmed,
    ...(weapon ? { weapon: weapon.name } : {}),
  };
}

/**
 * The plan of this turn: the foes the world offers, the fight that is on (if
 * any) with this round's dice, and the player as a fighter. Null when the
 * world offers no foes and no fight is on, or there is no fighter.
 */
export async function loadPlan(ctx) {
  const rules = readRules((await list(ctx, RULES_NAMESPACE))[0]);
  const available = {};
  for (const raw of await list(ctx, FOES_NAMESPACE)) {
    const foe = readFoe(raw);
    if (foe) available[foe.id] = foe;
  }
  const state = ctx.pluginData?.get
    ? await ctx.pluginData.get(STATE_NAMESPACE, STATE_KEY)
    : null;
  const active = state?.active === true && Array.isArray(state.foes);
  if (!active && Object.keys(available).length === 0) return null;
  const player = await fighterOf(ctx, rules);
  if (!player) return null;
  const plan = {
    active,
    round: active ? (state.round ?? 0) + 1 : 0,
    available,
    foes: active ? state.foes : [],
    player,
    ...(rules.downed ? { downed: rules.downed } : {}),
  };
  if (active)
    plan.dice = rollRound(plan, (min, max) => ctx.random.int(min, max));
  return plan;
}
