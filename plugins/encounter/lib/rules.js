import { parseDice } from "@covel/plugin-handlers-utils/dice";

/**
 * The rules of a fight, D&D style: an attack is a d20 plus the attack bonus
 * against the target's armour class (AC). A natural 20 always hits and is a
 * critical hit, which rolls the damage dice twice; a natural 1 always misses.
 * Advantage rolls the d20 twice and keeps the higher, disadvantage the lower;
 * having both cancels them.
 *
 * A fight starts with initiative: each side rolls a d20 plus its initiative
 * modifier, and the foes that beat the player act before the player each
 * round (the player wins ties). A foe's hit can call for a saving throw that
 * leaves the player poisoned, frightened or prone. Outside a fight the player
 * recovers by resting (a short rest spends hit dice, a long rest restores
 * hit points and half the hit dice) or with a healing item, which takes the action in a fight.
 *
 * Everything here is pure. The tactician rolls the dice before the story and
 * plans the turn; the guard and the recorder resolve the story's receipt
 * against that plan (`resolveRound`), so all three agree.
 */

export const FOES_NAMESPACE = "foes";
export const RULES_NAMESPACE = "combat";
export const STATE_NAMESPACE = "encounter";
export const STATE_KEY = "current";
/** The player's hit dice left between long rests, apart from the fight the panel shows. */
export const VIGOR_NAMESPACE = "vigor";
export const EDGES = ["advantage", "disadvantage"];
export const ENDS = ["fled", "parley"];
export const RESTS = ["short", "long"];
/**
 * Conditions a foe's hit can cause. Poisoned and frightened give the player's
 * attacks disadvantage until the fight ends; prone gives the foes' attacks
 * advantage until the player stands up at its next action.
 */
export const CONDITIONS = ["poisoned", "frightened", "prone"];
const HINDERING = ["poisoned", "frightened"];
/** The most foes one fight starts with. */
export const MAX_FOES = 6;

export const DEFAULT_RULES = {
  proficiency: 2,
  armorClass: 10,
  unarmed: 1,
  hp: "hp",
  rating: "score",
  hitDie: "1d8",
  hitDice: 2,
};

const NO_DICE = { count: 0, sides: 0, bonus: 0 };

/**
 * Damage as written by an author: dice notation without keep (`1d6+2`) or a
 * whole number. Returns `{ count, sides, bonus }`, with no dice for a number,
 * or null when it is neither.
 */
export function parseDamage(value) {
  if (Number.isSafeInteger(value) && value >= 0 && value <= 1000)
    return { count: 0, sides: 0, bonus: value };
  if (typeof value !== "string") return null;
  const parsed = parseDice(value);
  if (!parsed.ok || parsed.spec.keep) return null;
  const { count, sides, bonus = 0 } = parsed.spec;
  return { count, sides, bonus };
}

/** The mean of a damage spec, to choose the best weapon. */
export function meanDamage(spec) {
  return (spec.count * (spec.sides + 1)) / 2 + spec.bonus;
}

/** Roll `count` dice of `sides` with `ctx.random.int` (max exclusive). */
export function rollDamageDice(spec, int) {
  return Array.from({ length: spec.count }, () => int(1, spec.sides + 1));
}

/**
 * An attribute value as a modifier: an ability score gives (score - 10) / 2
 * rounded down; `rating: value` uses the value.
 */
export function abilityModifier(rules, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return rules.rating === "value"
    ? Math.trunc(value)
    : Math.floor((value - 10) / 2);
}

function attributeId(value) {
  return typeof value === "string" && value ? value : undefined;
}

/** The world's rules merged over the defaults; malformed fields are dropped. */
export function readRules(raw) {
  const rules = { ...DEFAULT_RULES };
  if (!raw || typeof raw !== "object") return rules;
  for (const key of ["proficiency", "armorClass"])
    if (Number.isSafeInteger(raw[key])) rules[key] = raw[key];
  if (parseDamage(raw.unarmed)) rules.unarmed = raw.unarmed;
  if (typeof raw.hp === "string" && raw.hp) rules.hp = raw.hp;
  if (raw.rating === "score" || raw.rating === "value")
    rules.rating = raw.rating;
  for (const key of [
    "armorAttribute",
    "initiativeAttribute",
    "restAttribute",
    "maxHpAttribute",
  ])
    if (attributeId(raw[key])) rules[key] = raw[key];
  if (Array.isArray(raw.attackAttributes))
    rules.attackAttributes = raw.attackAttributes.filter(attributeId);
  if (parseDamage(raw.hitDie)?.count === 1) rules.hitDie = raw.hitDie;
  if (
    Number.isSafeInteger(raw.hitDice) &&
    raw.hitDice >= 0 &&
    raw.hitDice <= 20
  )
    rules.hitDice = raw.hitDice;
  if (typeof raw.downed === "string" && raw.downed.trim())
    rules.downed = raw.downed.trim();
  return rules;
}

function readOnHit(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const { condition, save, dc } = raw;
  if (!CONDITIONS.includes(condition) || !Number.isSafeInteger(dc))
    return undefined;
  return { condition, ...(attributeId(save) ? { save } : {}), dc };
}

/** A foe of the world's list, or null when a required field is malformed. */
export function readFoe(raw) {
  if (!raw || typeof raw !== "object") return null;
  const { id, name, hp, armorClass, attack, damage } = raw;
  if (
    typeof id !== "string" ||
    !id ||
    typeof name !== "string" ||
    !name.trim() ||
    !Number.isSafeInteger(hp) ||
    hp < 1 ||
    !Number.isSafeInteger(armorClass) ||
    !Number.isSafeInteger(attack) ||
    !parseDamage(damage)
  )
    return null;
  const onHit = readOnHit(raw.onHit);
  return {
    id,
    name: name.trim(),
    ...(typeof raw.description === "string" && raw.description.trim()
      ? { description: raw.description.trim() }
      : {}),
    hp,
    armorClass,
    attack,
    damage,
    ...(Number.isSafeInteger(raw.morale) && raw.morale > 0
      ? { morale: raw.morale }
      : {}),
    ...(Number.isSafeInteger(raw.initiative)
      ? { initiative: raw.initiative }
      : {}),
    ...(onHit ? { onHit } : {}),
  };
}

/**
 * The foes a fight starts with, from the ids the story named, in initiative
 * order. A repeated id is another foe of that kind: its key and name get a
 * number. `rolls` holds a d20 for each foe in the order named.
 *
 * @returns {Array<Record<string, any>> | null} null when an id is unknown.
 */
export function startFoes(available, ids, rolls = []) {
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  const seen = new Map();
  // A numbered key skips the ids of the world's foes and the keys already
  // given, so `wolf` twice next to a foe with the id `wolf-2` stays apart.
  const taken = new Set([...Object.keys(available), ...ids]);
  const keyOf = (id, number) => {
    let key = `${id}-${number}`;
    for (let extra = number; taken.has(key); extra += 1)
      key = `${id}-${number}-${extra}`;
    taken.add(key);
    return key;
  };
  const foes = [];
  for (const [index, id] of ids.entries()) {
    const foe = Object.hasOwn(available, id) ? available[id] : undefined;
    if (!foe) return null;
    const number = (seen.get(id) ?? 0) + 1;
    seen.set(id, number);
    const several = counts.get(id) > 1;
    foes.push({
      key: several ? keyOf(id, number) : id,
      id,
      name: several ? `${foe.name} ${number}` : foe.name,
      hp: foe.hp,
      maxHp: foe.hp,
      armorClass: foe.armorClass,
      attack: foe.attack,
      damage: foe.damage,
      ...(foe.morale ? { morale: foe.morale } : {}),
      ...(foe.onHit ? { onHit: foe.onHit } : {}),
      initiative: (rolls[index] ?? 10) + (foe.initiative ?? 0),
      status: "active",
    });
  }
  // A stable sort keeps the named order among equal initiatives.
  return foes.sort((a, b) => b.initiative - a.initiative);
}

function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

function signed(value) {
  return value < 0 ? `- ${-value}` : `+ ${value}`;
}

/** The edge left of several: advantage and disadvantage cancel. */
export function combineEdges(edges) {
  const has = (edge) => edges.includes(edge);
  if (has("advantage") && has("disadvantage")) return undefined;
  return EDGES.find(has);
}

/** The d20 an attack keeps: the first, or the better / worse of two. */
export function keptD20(pair, edge) {
  if (edge === "advantage") return Math.max(pair[0], pair[1]);
  if (edge === "disadvantage") return Math.min(pair[0], pair[1]);
  return pair[0];
}

/** Total of dice plus bonus, at least 1: healing and hit dice. */
function healed(spec, rolls, bonus = 0) {
  return Math.max(1, sum(rolls) + spec.bonus + bonus);
}

/**
 * One attack: a natural d20 plus `bonus` against `armorClass`. Damage is the
 * rolled dice (and the critical dice on a natural 20), the spec's bonus and
 * `damageBonus`, at least 1 on a hit.
 */
export function attackResult({
  natural,
  bonus,
  armorClass,
  damage,
  damageBonus = 0,
  rolls,
  critRolls,
}) {
  const critical = natural === 20;
  const total = natural + bonus;
  const hit = critical || (natural !== 1 && total >= armorClass);
  const spec = parseDamage(damage) ?? NO_DICE;
  const dealt = hit
    ? Math.max(
        1,
        sum(rolls) + (critical ? sum(critRolls) : 0) + spec.bonus + damageBonus,
      )
    : 0;
  return {
    natural,
    total,
    hit,
    critical,
    damage: dealt,
    text: `${natural} ${signed(bonus)} = ${total} vs AC ${armorClass}`,
  };
}

/** The dice of healing items: one set for each kind the player carries. */
function rollHeals(player, int) {
  return Object.fromEntries(
    (player.heals ?? []).map((item) => [
      item.name,
      rollDamageDice(parseDamage(item.heal) ?? NO_DICE, int),
    ]),
  );
}

/**
 * Roll the dice of a turn without a fight: initiative for a fight the story
 * may start (the player's, then one for each foe it may name), the hit dice
 * a short rest may spend, and each healing item.
 */
export function rollIdle({ player }, int) {
  const die = parseDamage(player.hitDice?.die) ?? NO_DICE;
  return {
    initiative: Array.from({ length: MAX_FOES + 1 }, () => int(1, 21)),
    hitDice: Array.from(
      { length: player.hitDice?.left ?? 0 },
      () => rollDamageDice(die, int)[0] ?? 0,
    ),
    heals: rollHeals(player, int),
  };
}

/**
 * Roll the dice of a round: the player's attack (two d20 for an edge), each
 * standing foe's attack (two d20 too) and saving throw, and the healing items.
 */
export function rollRound({ player, foes }, int) {
  const weapon = parseDamage(player.damage) ?? NO_DICE;
  return {
    attack: [int(1, 21), int(1, 21)],
    damage: rollDamageDice(weapon, int),
    crit: rollDamageDice(weapon, int),
    heals: rollHeals(player, int),
    foes: Object.fromEntries(
      foes
        .filter((foe) => foe.status === "active")
        .map((foe) => {
          const spec = parseDamage(foe.damage) ?? NO_DICE;
          return [
            foe.key,
            {
              d20: [int(1, 21), int(1, 21)],
              damage: rollDamageDice(spec, int),
              crit: rollDamageDice(spec, int),
              save: int(1, 21),
            },
          ];
        }),
    ),
  };
}

const standing = (foes) => foes.filter((foe) => foe.status === "active");

/** Whether a foe acts before the player: a higher initiative (ties go to the player). */
function actsFirst(plan, foe) {
  return (foe.initiative ?? 0) > (plan.player.initiative ?? 0);
}

/**
 * A foe's attack on the player in `state` ({ hp, conditions }), which it
 * updates: the damage, and the condition of a failed saving throw.
 */
export function foeAttack(plan, foe, state) {
  const dice = plan.dice.foes[foe.key];
  const edge = state.conditions.includes("prone") ? "advantage" : undefined;
  const result = attackResult({
    natural: keptD20(dice.d20, edge),
    bonus: foe.attack,
    armorClass: plan.player.armorClass,
    damage: foe.damage,
    rolls: dice.damage,
    critRolls: dice.crit,
  });
  const before = state.hp;
  state.hp = Math.max(0, state.hp - result.damage);
  const blow = {
    key: foe.key,
    name: foe.name,
    ...(edge ? { edge } : {}),
    hit: result.hit,
    critical: result.critical,
    damage: result.damage,
    text: result.text,
    before,
    after: state.hp,
  };
  const onHit = foe.onHit;
  if (result.hit && state.hp > 0 && onHit) {
    const bonus = plan.player.saves?.[onHit.save] ?? 0;
    const total = dice.save + bonus;
    const saved = total >= onHit.dc;
    blow.save = {
      condition: onHit.condition,
      saved,
      text: `${dice.save} ${signed(bonus)} = ${total} vs DC ${onHit.dc}`,
    };
    if (!saved && !state.conditions.includes(onHit.condition))
      state.conditions = [...state.conditions, onHit.condition];
  }
  return blow;
}

/**
 * The round up to the player's action: the attacks of the foes that act
 * first, and the player standing up from prone. `downed` is true when they
 * leave the player at 0 hit points, so the player does not act.
 */
export function openingOf(plan) {
  const state = {
    hp: plan.player.hp,
    conditions: [...(plan.player.conditions ?? [])],
  };
  const blows = [];
  for (const foe of standing(plan.foes)) {
    if (state.hp === 0) break;
    if (actsFirst(plan, foe)) blows.push(foeAttack(plan, foe, state));
  }
  const stood = state.hp > 0 && state.conditions.includes("prone");
  if (stood)
    state.conditions = state.conditions.filter((name) => name !== "prone");
  return { state, blows, downed: state.hp === 0, stood };
}

/** The edge the player's attack keeps: the fiction's and a hindering condition's. */
function keptEdge(plan, edge) {
  const { state } = openingOf(plan);
  const hindered = state.conditions.some((name) => HINDERING.includes(name));
  return combineEdges([
    ...(edge ? [edge] : []),
    ...(hindered ? ["disadvantage"] : []),
  ]);
}

/**
 * The player's attack roll with `attribute` before any target is chosen:
 * the d20 kept, the total, and the damage of a hit. It hits a foe whose
 * armor class the total reaches; a natural 20 always hits (critical) and a
 * natural 1 always misses. Null for an attribute that is not listed.
 */
export function attackRoll(plan, attribute, edge) {
  const attack = plan.player.attacks.find((entry) => entry.id === attribute);
  if (!attack || (edge !== undefined && !EDGES.includes(edge))) return null;
  const kept = keptEdge(plan, edge);
  const natural = keptD20(plan.dice.attack, kept);
  // Armor class 1 reaches every total that hits at all, so `damage` is the
  // damage of a hit; a natural 1 still misses.
  const result = attackResult({
    natural,
    bonus: attack.bonus,
    armorClass: 1,
    damage: plan.player.damage,
    damageBonus: attack.modifier,
    rolls: plan.dice.damage,
    critRolls: plan.dice.crit,
  });
  return {
    attack,
    ...(kept ? { edge: kept } : {}),
    natural,
    total: result.total,
    critical: result.critical,
    damage: result.damage,
    text: `${natural} ${signed(attack.bonus)} = ${result.total}`,
  };
}

/**
 * The player's attack on `target` with `attribute`, or null when invalid.
 * `edge` is what the fiction gives; a hindering condition adds disadvantage.
 */
export function playerAttack(plan, { target, attribute, edge }) {
  const foe = plan.foes.find(
    (candidate) => candidate.key === target && candidate.status === "active",
  );
  const attack = plan.player.attacks.find((entry) => entry.id === attribute);
  if (!foe || !attack || (edge !== undefined && !EDGES.includes(edge)))
    return null;
  const kept = keptEdge(plan, edge);
  return {
    foe,
    attack,
    ...(kept ? { edge: kept } : {}),
    ...attackResult({
      natural: keptD20(plan.dice.attack, kept),
      bonus: attack.bonus,
      armorClass: foe.armorClass,
      damage: plan.player.damage,
      damageBonus: attack.modifier,
      rolls: plan.dice.damage,
      critRolls: plan.dice.crit,
    }),
  };
}

/** The hit points a healing item gives with this turn's dice. */
export function healOf(plan, name) {
  const item = (plan.player.heals ?? []).find((entry) => entry.name === name);
  if (!item) return null;
  return {
    item: item.name,
    amount: healed(
      parseDamage(item.heal) ?? NO_DICE,
      plan.dice.heals?.[item.name] ?? [],
    ),
  };
}

/**
 * What a rest gives with this turn's dice. A player at 0 hit points comes to
 * with 1 first. A short rest spends hit dice one at a time (each the die plus
 * the rest attribute's modifier, at least 1) until hit points are full or no
 * die is left; a long rest restores all hit points and gives back up to half
 * the hit dice (at least one).
 */
export function restOf(plan, kind) {
  const { player } = plan;
  const cameTo = player.hp === 0;
  let hp = Math.max(1, player.hp);
  const left = player.hitDice?.left ?? 0;
  if (kind === "long") {
    // SRD 5.1: a long rest gives back spent hit dice up to half the total
    // (at least one).
    const max = player.hitDice?.max ?? 0;
    const regained = max > 0 ? Math.max(1, Math.floor(max / 2)) : 0;
    return {
      kind,
      cameTo,
      hp: player.maxHp,
      hitDice: { before: left, after: Math.min(max, left + regained) },
      spent: [],
    };
  }
  const die = parseDamage(player.hitDice?.die) ?? NO_DICE;
  const spent = [];
  for (const roll of (plan.dice.hitDice ?? []).slice(0, left)) {
    if (hp >= player.maxHp) break;
    const gain = healed(die, [roll], player.restModifier ?? 0);
    spent.push(gain);
    hp = Math.min(player.maxHp, hp + gain);
  }
  return {
    kind,
    cameTo,
    hp,
    hitDice: { before: left, after: left - spent.length },
    spent,
  };
}

function carried(plan) {
  return (plan.player.heals ?? []).map((item) => item.name);
}

function actionCount(receipt, keys) {
  return keys.filter((key) => receipt[key] !== undefined).length;
}

function idleProblem(plan, receipt) {
  if (receipt.attack || receipt.end)
    return "no fight is on: report `start`, `rest` or `use`";
  if (actionCount(receipt, ["start", "rest", "use"]) !== 1)
    return "with no fight on, report exactly one of `start`, `rest` and `use`";
  if (receipt.rest !== undefined)
    return RESTS.includes(receipt.rest) ? undefined : "`rest` is short or long";
  if (receipt.use !== undefined)
    return healOf(plan, receipt.use)
      ? undefined
      : `\`use\` names a healing item the player carries: ${carried(plan).join(", ") || "none"}`;
  if (plan.player.hp === 0)
    return "the player is down at 0 hit points and cannot fight: rest or use a healing item first";
  if (!Array.isArray(receipt.start) || receipt.start.length === 0)
    return "`start` lists the ids of the foes that fight";
  if (receipt.start.length > MAX_FOES)
    return `a fight starts with at most ${MAX_FOES} foes`;
  const unknown = receipt.start.filter(
    (id) => typeof id !== "string" || !Object.hasOwn(plan.available, id),
  );
  return unknown.length
    ? `unknown foe ids: ${unknown.join(", ")}; use ids from the list: ${Object.keys(plan.available).join(", ")}`
    : undefined;
}

/**
 * Why a receipt cannot be resolved against the plan, or undefined. With no
 * fight on the receipt holds one of `start` (foe ids), `rest` (short or
 * long) and `use` (a healing item). In a fight it holds the player's action,
 * `attack` ({ target, attribute, edge?, hit }) or `use`, and an optional
 * `end` (fled or parley).
 */
export function receiptProblem(plan, receipt) {
  if (!receipt || typeof receipt !== "object") return "the receipt is empty";
  if (!plan.active) return idleProblem(plan, receipt);
  if (receipt.start !== undefined || receipt.rest !== undefined)
    return "a fight is already on: do not report `start` or `rest`";
  if (receipt.end !== undefined && !ENDS.includes(receipt.end))
    return "`end` is fled or parley";
  if (receipt.attack !== undefined && receipt.use !== undefined)
    return "the player takes one action a round: `attack` or `use`, not both";
  if (
    (receipt.attack !== undefined || receipt.use !== undefined) &&
    openingOf(plan).downed
  )
    return "the player is downed before acting this round: report no `attack` or `use`";
  if (receipt.use !== undefined)
    return healOf(plan, receipt.use)
      ? undefined
      : `\`use\` names a healing item the player carries: ${carried(plan).join(", ") || "none"}`;
  if (receipt.attack === undefined) return undefined;
  const attack = receipt.attack;
  if (!standing(plan.foes).some((foe) => foe.key === attack?.target))
    return `the target must be a standing foe: ${standing(plan.foes)
      .map((foe) => foe.key)
      .join(", ")}`;
  if (!plan.player.attacks.some((entry) => entry.id === attack.attribute))
    return `the attribute must be one of: ${plan.player.attacks
      .map((entry) => entry.id)
      .join(", ")}`;
  if (attack.edge !== undefined && !EDGES.includes(attack.edge))
    return "`edge` is advantage or disadvantage";
  if (typeof attack.hit !== "boolean") return "`hit` is true or false";
  return undefined;
}

function resolveIdle(plan, receipt) {
  const before = plan.player.hp;
  if (receipt.rest) {
    const rest = restOf(plan, receipt.rest);
    return { kind: "rest", rest, player: { before, after: rest.hp } };
  }
  if (receipt.use) {
    const heal = healOf(plan, receipt.use);
    const after = Math.min(plan.player.maxHp, before + heal.amount);
    return {
      kind: "use",
      use: { ...heal, before, after },
      player: { before, after },
    };
  }
  const rolls = plan.dice?.initiative ?? [];
  return {
    kind: "start",
    initiative: (rolls[0] ?? 10) + (plan.player.initiativeBonus ?? 0),
    foes: startFoes(plan.available, receipt.start, rolls.slice(1)),
    player: { before, after: before },
  };
}

/**
 * Resolve a receipt against the plan. Call `receiptProblem` first.
 *
 * Without a fight a receipt starts one (initiative is rolled; blows are
 * exchanged from the next round), rests, or uses a healing item. A round
 * goes in initiative order: the foes that beat the player attack, then the
 * player stands up if prone and takes its action (an attack or a healing
 * item), then the other standing foes attack unless the story ends the fight
 * by parley. A foe at 0 hit points is defeated; one a hit leaves at or below
 * its morale flees. The player at 0 is downed and the fight ends; it is won
 * when no foe stands, and fleeing ends it after the foes' attacks.
 */
export function resolveRound(plan, receipt) {
  if (!plan.active) return resolveIdle(plan, receipt);
  const foes = plan.foes.map((foe) => ({ ...foe }));
  const opening = openingOf(plan);
  const state = opening.state;
  let attack;
  let use;
  if (!opening.downed && receipt.attack) {
    const result = playerAttack(plan, receipt.attack);
    const foe = foes.find((candidate) => candidate.key === result.foe.key);
    const before = foe.hp;
    foe.hp = Math.max(0, foe.hp - result.damage);
    if (foe.hp === 0) foe.status = "defeated";
    else if (result.hit && foe.morale && foe.hp <= foe.morale)
      foe.status = "fled";
    attack = {
      target: foe.key,
      name: foe.name,
      attribute: result.attack.id,
      ...(result.edge ? { edge: result.edge } : {}),
      hit: result.hit,
      critical: result.critical,
      damage: result.damage,
      text: result.text,
      before,
      after: foe.hp,
      status: foe.status,
    };
  }
  if (!opening.downed && receipt.use) {
    const heal = healOf(plan, receipt.use);
    const before = state.hp;
    state.hp = Math.min(plan.player.maxHp, state.hp + heal.amount);
    use = { ...heal, before, after: state.hp };
  }
  const foeAttacks = [];
  if (receipt.end !== "parley")
    for (const foe of standing(foes)) {
      if (state.hp === 0) break;
      if (!actsFirst(plan, foe)) foeAttacks.push(foeAttack(plan, foe, state));
    }
  const end =
    state.hp === 0
      ? "downed"
      : standing(foes).length === 0
        ? "victory"
        : receipt.end;
  return {
    kind: "round",
    round: plan.round,
    opening: opening.blows,
    ...(opening.stood ? { stood: true } : {}),
    attack,
    use,
    foeAttacks,
    foes,
    conditions: end ? [] : state.conditions,
    player: { before: plan.player.hp, after: state.hp },
    ...(end ? { end } : {}),
  };
}
