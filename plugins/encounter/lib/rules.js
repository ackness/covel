import { parseDice } from "@covel/plugin-handlers-utils/dice";

/**
 * The rules of a fight, D&D style: an attack is a d20 plus the attack bonus
 * against the target's armour class (AC). A natural 20 always hits and is a
 * critical hit, which rolls the damage dice twice; a natural 1 always misses.
 * Advantage rolls the d20 twice and keeps the higher, disadvantage the lower.
 *
 * Everything here is pure. The tactician rolls the dice of a round before the
 * story and plans it (`planRound`); the guard and the recorder resolve the
 * story's receipt against that plan (`resolveRound`), so all three agree.
 */

export const FOES_NAMESPACE = "foes";
export const RULES_NAMESPACE = "combat";
export const STATE_NAMESPACE = "encounter";
export const STATE_KEY = "current";
export const EDGES = ["advantage", "disadvantage"];
export const ENDS = ["fled", "parley"];
/** The most foes one fight starts with. */
export const MAX_FOES = 6;

export const DEFAULT_RULES = {
  proficiency: 2,
  armorClass: 10,
  unarmed: 1,
  hp: "hp",
  rating: "score",
};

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
 * An attribute value as an attack or armour modifier: an ability score
 * gives (score - 10) / 2 rounded down; `rating: value` uses the value.
 */
export function abilityModifier(rules, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return rules.rating === "value"
    ? Math.trunc(value)
    : Math.floor((value - 10) / 2);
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
  if (typeof raw.armorAttribute === "string" && raw.armorAttribute)
    rules.armorAttribute = raw.armorAttribute;
  if (Array.isArray(raw.attackAttributes))
    rules.attackAttributes = raw.attackAttributes.filter(
      (id) => typeof id === "string" && id,
    );
  if (typeof raw.downed === "string" && raw.downed.trim())
    rules.downed = raw.downed.trim();
  return rules;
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
  };
}

/**
 * The foes a fight starts with, from the ids the story named. A repeated id
 * is another foe of that kind: its key and name get a number.
 *
 * @returns {Array<Record<string, any>> | null} null when an id is unknown.
 */
export function startFoes(available, ids) {
  const counts = new Map();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  const seen = new Map();
  const foes = [];
  for (const id of ids) {
    const foe = available[id];
    if (!foe) return null;
    const index = (seen.get(id) ?? 0) + 1;
    seen.set(id, index);
    const several = counts.get(id) > 1;
    foes.push({
      key: several ? `${id}-${index}` : id,
      id,
      name: several ? `${foe.name} ${index}` : foe.name,
      hp: foe.hp,
      maxHp: foe.hp,
      armorClass: foe.armorClass,
      attack: foe.attack,
      damage: foe.damage,
      ...(foe.morale ? { morale: foe.morale } : {}),
      status: "active",
    });
  }
  return foes;
}

function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

function signed(value) {
  return value < 0 ? `- ${-value}` : `+ ${value}`;
}

/** The d20 an attack keeps: the first, or the better / worse of two. */
export function keptD20(pair, edge) {
  if (edge === "advantage") return Math.max(pair[0], pair[1]);
  if (edge === "disadvantage") return Math.min(pair[0], pair[1]);
  return pair[0];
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
  const spec = parseDamage(damage) ?? { count: 0, sides: 0, bonus: 0 };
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

/** Roll the dice of a round: the player's attack and each active foe's. */
export function rollRound({ player, foes }, int) {
  const weapon = parseDamage(player.damage) ?? { count: 0, sides: 0, bonus: 0 };
  return {
    attack: [int(1, 21), int(1, 21)],
    damage: rollDamageDice(weapon, int),
    crit: rollDamageDice(weapon, int),
    foes: Object.fromEntries(
      foes
        .filter((foe) => foe.status === "active")
        .map((foe) => {
          const spec = parseDamage(foe.damage) ?? {
            count: 0,
            sides: 0,
            bonus: 0,
          };
          return [
            foe.key,
            {
              d20: int(1, 21),
              damage: rollDamageDice(spec, int),
              crit: rollDamageDice(spec, int),
            },
          ];
        }),
    ),
  };
}

/** The player's attack on `target` with `attribute`, or null when invalid. */
export function playerAttack(plan, { target, attribute, edge }) {
  const foe = plan.foes.find(
    (candidate) => candidate.key === target && candidate.status === "active",
  );
  const attack = plan.player.attacks.find((entry) => entry.id === attribute);
  if (!foe || !attack || (edge !== undefined && !EDGES.includes(edge)))
    return null;
  return {
    foe,
    attack,
    ...attackResult({
      natural: keptD20(plan.dice.attack, edge),
      bonus: attack.bonus,
      armorClass: foe.armorClass,
      damage: plan.player.damage,
      damageBonus: attack.modifier,
      rolls: plan.dice.damage,
      critRolls: plan.dice.crit,
    }),
  };
}

/** A foe's attack on the player this round. */
export function foeAttack(plan, foe) {
  const dice = plan.dice.foes[foe.key];
  return attackResult({
    natural: dice.d20,
    bonus: foe.attack,
    armorClass: plan.player.armorClass,
    damage: foe.damage,
    rolls: dice.damage,
    critRolls: dice.crit,
  });
}

/**
 * Why a receipt cannot be resolved against the plan, or undefined. The
 * receipt holds what the story decided: `start` (foe ids) when no fight is
 * on; otherwise an optional `attack` ({ target, attribute, edge?, hit }) and
 * an optional `end` (fled or parley).
 */
export function receiptProblem(plan, receipt) {
  if (!receipt || typeof receipt !== "object") return "the receipt is empty";
  if (!plan.active) {
    if (receipt.attack || receipt.end)
      return "no fight is on: report only `start` with the ids of the foes that fight";
    if (!Array.isArray(receipt.start) || receipt.start.length === 0)
      return "no fight is on: `start` lists the ids of the foes that fight";
    if (receipt.start.length > MAX_FOES)
      return `a fight starts with at most ${MAX_FOES} foes`;
    const unknown = receipt.start.filter((id) => !plan.available[id]);
    return unknown.length
      ? `unknown foe ids: ${unknown.join(", ")}; use ids from the list: ${Object.keys(plan.available).join(", ")}`
      : undefined;
  }
  if (receipt.start !== undefined)
    return "a fight is already on: do not report `start`";
  if (receipt.end !== undefined && !ENDS.includes(receipt.end))
    return "`end` is fled or parley";
  if (receipt.attack === undefined) return undefined;
  const attack = receipt.attack;
  if (
    !plan.foes.some(
      (foe) => foe.key === attack?.target && foe.status === "active",
    )
  )
    return `the target must be a standing foe: ${plan.foes
      .filter((foe) => foe.status === "active")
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

/**
 * Resolve a receipt against the plan. Call `receiptProblem` first.
 *
 * A start opens the fight; blows are exchanged from the next round. A round
 * is the player's attack, then each foe still standing attacks the player in
 * order, unless the story ends it by parley. A foe at 0 hit points is
 * defeated; one at or below its morale flees. The player at 0 is downed and
 * the fight ends; it is won when no foe stands, and fleeing ends it after the
 * foes' attacks.
 */
export function resolveRound(plan, receipt) {
  if (!plan.active)
    return {
      kind: "start",
      foes: startFoes(plan.available, receipt.start),
      player: { before: plan.player.hp, after: plan.player.hp },
    };
  const foes = plan.foes.map((foe) => ({ ...foe }));
  let hp = plan.player.hp;
  let attack;
  if (receipt.attack) {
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
      ...(receipt.attack.edge ? { edge: receipt.attack.edge } : {}),
      hit: result.hit,
      critical: result.critical,
      damage: result.damage,
      text: result.text,
      before,
      after: foe.hp,
      status: foe.status,
    };
  }
  const foeAttacks = [];
  if (receipt.end !== "parley")
    for (const foe of foes) {
      if (foe.status !== "active" || hp === 0) continue;
      const result = foeAttack(plan, foe);
      const before = hp;
      hp = Math.max(0, hp - result.damage);
      foeAttacks.push({
        key: foe.key,
        name: foe.name,
        hit: result.hit,
        critical: result.critical,
        damage: result.damage,
        text: result.text,
        before,
        after: hp,
      });
    }
  const end =
    hp === 0
      ? "downed"
      : foes.every((foe) => foe.status !== "active")
        ? "victory"
        : receipt.end;
  return {
    kind: "round",
    round: plan.round,
    attack,
    foeAttacks,
    foes,
    player: { before: plan.player.hp, after: hp },
    ...(end ? { end } : {}),
  };
}
