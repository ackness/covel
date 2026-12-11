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
  rollIdle,
  rollRound,
  RULES_NAMESPACE,
  STATE_KEY,
  STATE_NAMESPACE,
  VIGOR_NAMESPACE,
} from "./rules.js";

const BAG_CONTRACT = "inventory.bag@2";

async function list(ctx, namespace) {
  if (!ctx.pluginData?.list) return [];
  return (await ctx.pluginData.list(namespace)).map(({ value }) => value);
}

// A bag is read a page at a time; this many pages is far past any real bag.
const MAX_BAG_PAGES = 20;

/**
 * What the player character carries, from the single provider of
 * `inventory.bag@2`; empty without one. The bag answers a page at a time
 * with the full count, so it is read page by page up to that count.
 */
async function carriedItems(ctx) {
  try {
    if (!ctx.services) return [];
    const providers = await ctx.services.discover(BAG_CONTRACT);
    if (providers.length !== 1) return [];
    const items = [];
    for (let page = 0; page < MAX_BAG_PAGES; page += 1) {
      const answer = await ctx.services.call(
        {
          ...providers[0],
          input: items.length ? { offset: items.length } : {},
        },
        { signal: ctx.signal },
      );
      const batch = Array.isArray(answer?.items) ? answer.items : [];
      items.push(...batch);
      const total = Number.isSafeInteger(answer?.total) ? answer.total : 0;
      if (batch.length === 0 || items.length >= total) break;
    }
    return items.filter((item) => item && item.quantity > 0);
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
 * each attack attribute, the damage of the best equipped weapon (or the
 * rules' unarmed damage), the maximum hit points (the character's own
 * `maxHpAttribute` when the world has one), the modifiers of initiative, saving throws and
 * hit dice, the hit dice left (kept per character in `vigor`) and the
 * healing items carried. Null without a player character or a numeric hit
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
  const vigor = ctx.pluginData?.get
    ? await ctx.pluginData.get(VIGOR_NAMESPACE, player.id)
    : null;
  // The character's own maximum when the world keeps one, else the attribute's.
  const maxAttribute = attributes.find(
    (attribute) =>
      attribute.id === rules.maxHpAttribute && attribute.type === "number",
  );
  const ownMax = maxAttribute && numberOf(fields, maxAttribute);
  const maxHp =
    typeof ownMax === "number" && ownMax >= 1
      ? Math.min(hpAttribute.max, Math.trunc(ownMax))
      : hpAttribute.max;
  const hp = Math.max(
    0,
    Math.min(maxHp, numberOf(fields, hpAttribute) ?? maxHp),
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
  const modifierOf = (id) => {
    const attribute = id && byId.get(id);
    return attribute?.type === "number"
      ? abilityModifier(rules, numberOf(fields, attribute))
      : 0;
  };
  const saves = Object.fromEntries(
    attributes
      .filter((attribute) => attribute.type === "number")
      .map((attribute) => [attribute.id, modifierOf(attribute.id)]),
  );
  const items = await carriedItems(ctx);
  const equipped = items.filter((item) => item.equipped === true);
  const heals = items
    .filter((item) => parseDamage(item.effects?.heal))
    .map((item) => ({
      name: item.name,
      heal: item.effects.heal,
      quantity: item.quantity,
    }));
  let weapon;
  for (const item of equipped) {
    const spec = parseDamage(item.effects?.damage);
    if (spec && (!weapon || meanDamage(spec) > meanDamage(weapon.spec)))
      weapon = { name: item.name, damage: item.effects.damage, spec };
  }
  let armor;
  for (const item of equipped)
    if (
      Number.isSafeInteger(item.effects?.armor) &&
      item.effects.armor > (armor?.bonus ?? 0)
    )
      armor = { name: item.name, bonus: item.effects.armor };
  return {
    id: player.id,
    name: player.name,
    version: player.version,
    hpAttribute: hpAttribute.id,
    hp,
    maxHp,
    armorClass:
      rules.armorClass + modifierOf(rules.armorAttribute) + (armor?.bonus ?? 0),
    ...(armor ? { armor: armor.name } : {}),
    attacks,
    damage: weapon?.damage ?? rules.unarmed,
    ...(weapon ? { weapon: weapon.name } : {}),
    initiativeBonus: modifierOf(
      rules.initiativeAttribute ?? rules.armorAttribute,
    ),
    saves,
    restModifier: modifierOf(rules.restAttribute),
    hitDice: {
      die: rules.hitDie,
      max: rules.hitDice,
      left: Number.isSafeInteger(vigor?.hitDice)
        ? Math.max(0, Math.min(rules.hitDice, vigor.hitDice))
        : rules.hitDice,
    },
    heals,
  };
}

/**
 * The plan of this turn: the foes the world offers, the fight that is on (if
 * any), the player as a fighter, and the dice of this round, or of a fight
 * start, a rest and the healing items when no fight is on. Null when the
 * world offers no foes and no fight is on, or there is no fighter.
 */
export async function loadPlan(ctx) {
  const rules = readRules((await list(ctx, RULES_NAMESPACE))[0]);
  const available = {};
  for (const raw of await list(ctx, FOES_NAMESPACE)) {
    const foe = readFoe(raw);
    if (foe) available[foe.id] = foe;
  }
  const get = (key) =>
    ctx.pluginData?.get ? ctx.pluginData.get(STATE_NAMESPACE, key) : null;
  const state = await get(STATE_KEY);
  let active = state?.active === true && Array.isArray(state.foes);
  if (!active && Object.keys(available).length === 0) return null;
  const player = await fighterOf(ctx, rules);
  if (!player) return null;
  // A fight is the character's who started it; another character acting
  // this turn neither fights it nor starts another over it. A fight whose
  // character has left the world can never end, so it no longer holds.
  if (active && state.playerId !== player.id) {
    const fighter = (ctx.world?.characters ?? []).some(
      (character) => character?.id === state.playerId,
    );
    if (fighter) return null;
    active = false;
  }
  if (active) {
    player.initiative = Number.isSafeInteger(state.initiative)
      ? state.initiative
      : 0;
    player.conditions = Array.isArray(state.conditions) ? state.conditions : [];
  }
  const plan = {
    active,
    round: active ? (state.round ?? 0) + 1 : 0,
    available,
    foes: active ? state.foes : [],
    player,
    ...(rules.downed ? { downed: rules.downed } : {}),
  };
  const int = (min, max) => ctx.random.int(min, max);
  plan.dice = active ? rollRound(plan, int) : rollIdle(plan, int);
  return plan;
}
