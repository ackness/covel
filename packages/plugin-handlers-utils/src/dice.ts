/**
 * Dice notation and check systems for plugins: pure functions with no random
 * source of their own. A caller rolls with `ctx.random.int` and resolves the
 * roll by the world's check system, so the roller that tells the story what
 * the dice give, the guard that checks a receipt and the recorder that keeps
 * it all reach the same outcome.
 */

/** The four difficulty steps a story chooses from, easiest first. */
export const DIFFICULTIES = ["easy", "normal", "hard", "extreme"] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

/** Check outcomes, worst first. A system that has no partial success or no criticals never gives them. */
export const CHECK_OUTCOMES = [
  "critical-failure",
  "failure",
  "partial-success",
  "success",
  "critical-success",
] as const;
export type CheckOutcome = (typeof CHECK_OUTCOMES)[number];

/** Rolling a check twice and keeping the better or the worse result. */
export const CHECK_EDGES = ["advantage", "disadvantage"] as const;
export type CheckEdge = (typeof CHECK_EDGES)[number];

/** A half-open integer source: `ctx.random.int`. */
export type RandomInt = (min: number, max: number) => number;

// ---------------------------------------------------------------------------
// Dice notation

export const MAX_DICE_COUNT = 100;
export const MAX_DIE_SIDES = 1000;
const MAX_BONUS = 10000;

/** `NdM`, optionally keeping the highest or lowest K dice, plus a flat bonus. */
export interface DiceSpec {
  readonly count: number;
  readonly sides: number;
  readonly keep?: {
    readonly which: "highest" | "lowest";
    readonly count: number;
  };
  readonly bonus: number;
}

export type DiceParseError =
  | "invalid-notation"
  | "invalid-count"
  | "invalid-sides"
  | "invalid-keep"
  | "invalid-bonus";

/**
 * Parse `NdM`, `NdMkhK`, `NdMklK` and a trailing `+B` / `-B`
 * (`2d20kh1`, `3d6+2`, `d20`). `N` defaults to 1.
 */
export function parseDice(
  input: string,
): { ok: true; spec: DiceSpec } | { ok: false; code: DiceParseError } {
  const match = /^(\d*)d(\d+)(?:(kh|kl)(\d+))?(?:([+-])(\d+))?$/i.exec(
    input.replace(/\s+/g, ""),
  );
  if (!match) return { ok: false, code: "invalid-notation" };
  const [, rawCount, rawSides, keepKind, rawKeep, sign, rawBonus] = match;
  const count = rawCount ? Number(rawCount) : 1;
  const sides = Number(rawSides);
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_DICE_COUNT)
    return { ok: false, code: "invalid-count" };
  if (!Number.isSafeInteger(sides) || sides < 2 || sides > MAX_DIE_SIDES)
    return { ok: false, code: "invalid-sides" };
  let keep: DiceSpec["keep"];
  if (keepKind) {
    const kept = Number(rawKeep);
    if (!Number.isSafeInteger(kept) || kept < 1 || kept > count)
      return { ok: false, code: "invalid-keep" };
    keep = {
      which: keepKind.toLowerCase() === "kh" ? "highest" : "lowest",
      count: kept,
    };
  }
  const bonus = rawBonus ? Number(rawBonus) * (sign === "-" ? -1 : 1) : 0;
  if (!Number.isSafeInteger(bonus) || Math.abs(bonus) > MAX_BONUS)
    return { ok: false, code: "invalid-bonus" };
  return { ok: true, spec: { count, sides, ...(keep ? { keep } : {}), bonus } };
}

/** The canonical notation of a spec: `2d20kh1`, `3d6+2`. */
export function formatDice(spec: DiceSpec): string {
  const keep = spec.keep
    ? `${spec.keep.which === "highest" ? "kh" : "kl"}${spec.keep.count}`
    : "";
  const bonus = spec.bonus
    ? spec.bonus > 0
      ? `+${spec.bonus}`
      : `${spec.bonus}`
    : "";
  return `${spec.count}d${spec.sides}${keep}${bonus}`;
}

export interface DiceRoll {
  readonly notation: string;
  /** Every die, in the order rolled. */
  readonly rolls: readonly number[];
  /** The dice that count: all of them, or those `keep` names. */
  readonly kept: readonly number[];
  readonly total: number;
}

/** Roll a spec with an injected random source. */
export function rollDice(spec: DiceSpec, int: RandomInt): DiceRoll {
  const rolls = Array.from({ length: spec.count }, () =>
    int(1, spec.sides + 1),
  );
  return { notation: formatDice(spec), rolls, ...keepAndTotal(spec, rolls) };
}

/** Which dice of a roll count, and the total; for dice rolled earlier. */
export function keepAndTotal(
  spec: DiceSpec,
  rolls: readonly number[],
): { kept: number[]; total: number } {
  let kept = [...rolls];
  if (spec.keep) {
    const order = rolls.map((value, index) => ({ value, index }));
    order.sort(
      (a, b) =>
        (spec.keep!.which === "highest"
          ? b.value - a.value
          : a.value - b.value) || a.index - b.index,
    );
    const chosen = new Set(
      order.slice(0, spec.keep.count).map((entry) => entry.index),
    );
    kept = rolls.filter((_, index) => chosen.has(index));
  }
  return {
    kept,
    total: kept.reduce((sum, value) => sum + value, 0) + spec.bonus,
  };
}

// ---------------------------------------------------------------------------
// Check systems

/**
 * How an attribute value becomes the number a check uses (its rating):
 * - `range`: scaled over the attribute's declared range to 0..limit
 *   (`round((value - min) / (max - min) × limit)`);
 * - `score`: an ability score, `floor((value - 10) / 2)`;
 * - `value`: the value itself, rounded down (a percentage skill, a dice pool).
 */
export type RatingRule = "range" | "score" | "value";

/** Target of a roll-under check at one difficulty: a percentage of the rating, then a shift. */
export interface UnderTarget {
  readonly percent: number;
  readonly shift: number;
}

interface SystemBase {
  readonly rating: RatingRule;
  /** Largest rating; `total` checks also go down to its negative, others to 0. */
  readonly limit: number;
  /** Whether a check may be rolled twice for advantage or disadvantage. */
  readonly edge: boolean;
}

/** Dice summed with the rating against a target number per difficulty (d20 + modifier vs DC; 2d6 + stat). */
export interface TotalSystem extends SystemBase {
  readonly resolution: "total";
  readonly dice: DiceSpec;
  readonly targets: Readonly<Record<Difficulty, number>>;
  /** A total this much below the target or less is a partial success. */
  readonly partial?: number;
  /** A natural (unmodified) total at or above `success`, at or below `failure`. */
  readonly critical?: { readonly success?: number; readonly failure?: number };
}

/** Dice rolled at or under a target made from the rating (d100 skill, 3d6 roll-under). */
export interface UnderSystem extends SystemBase {
  readonly resolution: "under";
  readonly dice: DiceSpec;
  readonly targets: Readonly<Record<Difficulty, UnderTarget>>;
  /** A natural roll at or below `success`, at or above `failure`. */
  readonly critical?: { readonly success?: number; readonly failure?: number };
}

/** A pool of as many dice as the rating; each die at or above `success` counts. */
export interface PoolSystem extends SystemBase {
  readonly resolution: "pool";
  readonly sides: number;
  /** A die showing this or more is a success. */
  readonly success: number;
  /** Successes needed at each difficulty. */
  readonly targets: Readonly<Record<Difficulty, number>>;
  /** One success short of the target or less (this many) is a partial success. */
  readonly partial?: number;
  /**
   * `success`: this many successes or more is a critical success;
   * `failure`: no successes and at least this many ones is a critical failure.
   */
  readonly critical?: { readonly success?: number; readonly failure?: number };
}

export type CheckSystem = TotalSystem | UnderSystem | PoolSystem;

/**
 * The system of a world without one: a d20 plus a modifier scaled from the
 * attribute's range to 0..10, against DC 8/12/16/20; a natural 20 is a
 * critical success and a natural 1 a critical failure.
 */
export const DEFAULT_CHECK_SYSTEM: TotalSystem = Object.freeze({
  resolution: "total",
  dice: Object.freeze({ count: 1, sides: 20, bonus: 0 }),
  targets: Object.freeze({ easy: 8, normal: 12, hard: 16, extreme: 20 }),
  critical: Object.freeze({ success: 20, failure: 1 }),
  rating: "range",
  limit: 10,
  edge: false,
}) as TotalSystem;

type Raw = Record<string, unknown>;
const isObject = (value: unknown): value is Raw =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isInt = (value: unknown): value is number => Number.isSafeInteger(value);

function targetsOf<T>(
  raw: unknown,
  read: (value: unknown) => T | undefined,
): Record<Difficulty, T> | string {
  if (!isObject(raw)) return "targets must name easy, normal, hard and extreme";
  const out = {} as Record<Difficulty, T>;
  for (const difficulty of DIFFICULTIES) {
    const value = read(raw[difficulty]);
    if (value === undefined) return `targets.${difficulty} is invalid`;
    out[difficulty] = value;
  }
  return out;
}

/**
 * The first difficulty whose target makes a check easier than the one
 * before it, or undefined. `harder` says whether `next` is at least as
 * hard as `previous`.
 */
function easierStep<T>(
  targets: Record<Difficulty, T>,
  harder: (previous: T, next: T) => boolean,
): string | undefined {
  for (let index = 1; index < DIFFICULTIES.length; index += 1) {
    const previous = DIFFICULTIES[index - 1]!;
    const next = DIFFICULTIES[index]!;
    if (!harder(targets[previous], targets[next]))
      return `targets.${next} makes a check easier than targets.${previous}; each difficulty must be at least as hard as the one before`;
  }
  return undefined;
}

function criticalOf(
  raw: unknown,
): { success?: number; failure?: number } | undefined | string {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) return "critical must be an object";
  const out: { success?: number; failure?: number } = {};
  for (const key of ["success", "failure"] as const) {
    if (raw[key] === undefined) continue;
    if (!isInt(raw[key]) || (raw[key] as number) < 1)
      return `critical.${key} must be a positive integer`;
    out[key] = raw[key] as number;
  }
  return out;
}

/**
 * Read a world's check system. Returns the system, or a message for the
 * author when the data is not one. `undefined` gives the default system.
 */
export function readCheckSystem(
  raw: unknown,
): { ok: true; system: CheckSystem } | { ok: false; error: string } {
  if (raw === undefined || raw === null)
    return { ok: true, system: DEFAULT_CHECK_SYSTEM };
  if (!isObject(raw))
    return { ok: false, error: "a check system must be an object" };
  const fail = (error: string) => ({ ok: false as const, error });
  const resolution = raw.resolution;
  const rating = raw.rating ?? (resolution === "total" ? "range" : "value");
  if (rating !== "range" && rating !== "score" && rating !== "value")
    return fail("rating must be range, score or value");
  const limit = raw.limit ?? (resolution === "under" ? 100 : 10);
  if (
    !isInt(limit) ||
    limit < 1 ||
    limit > (resolution === "pool" ? MAX_DICE_COUNT : 1000)
  )
    return fail("limit is out of range");
  if (raw.edge !== undefined && typeof raw.edge !== "boolean")
    return fail("edge must be true or false");
  const base = { rating, limit, edge: raw.edge === true } as const;
  const critical = criticalOf(raw.critical);
  if (typeof critical === "string") return fail(critical);
  const partial = raw.partial;
  if (partial !== undefined && (!isInt(partial) || partial < 1))
    return fail("partial must be a positive integer");

  if (resolution === "total" || resolution === "under") {
    if (typeof raw.dice !== "string")
      return fail("dice must be notation such as 1d20");
    const parsed = parseDice(raw.dice);
    if (!parsed.ok) return fail(`dice: ${parsed.code}`);
    if (resolution === "total") {
      const targets = targetsOf(raw.targets, (value) =>
        isInt(value) ? value : undefined,
      );
      if (typeof targets === "string") return fail(targets);
      const inverted = easierStep(targets, (a, b) => b >= a);
      if (inverted) return fail(inverted);
      return {
        ok: true,
        system: {
          resolution,
          dice: parsed.spec,
          targets,
          ...base,
          ...(partial ? { partial } : {}),
          ...(critical ? { critical } : {}),
        },
      };
    }
    if (partial !== undefined)
      return fail("partial is not used by under checks");
    const targets = targetsOf<UnderTarget>(raw.targets, (value) => {
      if (!isObject(value)) return undefined;
      const percent = value.percent ?? 100;
      const shift = value.shift ?? 0;
      return isInt(percent) && percent > 0 && percent <= 1000 && isInt(shift)
        ? { percent, shift }
        : undefined;
    });
    if (typeof targets === "string") return fail(targets);
    // Rolling under: a harder check keeps less of the rating and shifts it
    // down no less.
    const inverted = easierStep(
      targets,
      (a, b) => b.percent <= a.percent && b.shift <= a.shift,
    );
    if (inverted) return fail(inverted);
    return {
      ok: true,
      system: {
        resolution,
        dice: parsed.spec,
        targets,
        ...base,
        ...(critical ? { critical } : {}),
      },
    };
  }
  if (resolution === "pool") {
    const { sides, success } = raw;
    if (!isInt(sides) || sides < 2 || sides > MAX_DIE_SIDES)
      return fail("sides is out of range");
    if (!isInt(success) || success < 1 || success > sides)
      return fail("success must be a face of the die");
    const targets = targetsOf(raw.targets, (value) =>
      isInt(value) && value >= 1 ? value : undefined,
    );
    if (typeof targets === "string") return fail(targets);
    const inverted = easierStep(targets, (a, b) => b >= a);
    if (inverted) return fail(inverted);
    return {
      ok: true,
      system: {
        resolution,
        sides,
        success,
        targets,
        ...base,
        ...(partial ? { partial } : {}),
        ...(critical ? { critical } : {}),
      },
    };
  }
  return fail("resolution must be total, under or pool");
}

/** The lowest and highest rating of a system. */
export function ratingBounds(system: CheckSystem): {
  min: number;
  max: number;
} {
  return {
    min: system.resolution === "total" ? -system.limit : 0,
    max: system.limit,
  };
}

/** Hold a rating to the system's bounds. */
export function clampRating(system: CheckSystem, rating: number): number {
  const { min, max } = ratingBounds(system);
  return Math.min(max, Math.max(min, rating));
}

/**
 * The rating an attribute value gives, by the system's rating rule, held to
 * its bounds. `range` needs the attribute's declared maximum; without one
 * the value itself is used.
 */
export function attributeRating(
  system: CheckSystem,
  value: number,
  declared?: { readonly min?: unknown; readonly max?: unknown },
): number {
  // Ratings are whole numbers: a fractional value rounds down, so the
  // modifier a receipt reports is always an integer.
  let rating = Math.floor(value);
  if (system.rating === "score") rating = Math.floor((value - 10) / 2);
  else if (system.rating === "range") {
    const min = typeof declared?.min === "number" ? declared.min : 0;
    const max = declared?.max;
    if (typeof max === "number" && max > min)
      rating = Math.round(
        ((Math.min(Math.max(value, min), max) - min) / (max - min)) *
          system.limit,
      );
  }
  return clampRating(system, rating);
}

/** One check's dice, rolled before the story: a second set when the system allows an edge. */
export interface CheckDice {
  readonly rolls: readonly number[];
  readonly second?: readonly number[];
}

/** How many dice of what size one roll of a check needs. */
function diceShape(system: CheckSystem): { count: number; sides: number } {
  return system.resolution === "pool"
    ? { count: system.limit, sides: system.sides }
    : { count: system.dice.count, sides: system.dice.sides };
}

/** Roll the dice of one check, before anyone knows the rating or difficulty. */
export function rollCheck(system: CheckSystem, int: RandomInt): CheckDice {
  const { count, sides } = diceShape(system);
  const roll = () => Array.from({ length: count }, () => int(1, sides + 1));
  return system.edge ? { rolls: roll(), second: roll() } : { rolls: roll() };
}

/** Whether stored dice have the shape this system rolls. */
export function isCheckDice(
  system: CheckSystem,
  value: unknown,
): value is CheckDice {
  if (!isObject(value)) return false;
  const { count, sides } = diceShape(system);
  const valid = (set: unknown) =>
    Array.isArray(set) &&
    set.length === count &&
    set.every((die) => isInt(die) && die >= 1 && die <= sides);
  return (
    valid(value.rolls) &&
    (system.edge ? valid(value.second) : value.second === undefined)
  );
}

export interface CheckResult {
  readonly outcome: CheckOutcome;
  readonly difficulty: Difficulty;
  readonly rating: number;
  readonly edge?: CheckEdge;
  /** The dice that decided it (the kept set when rolled twice). */
  readonly dice: readonly number[];
  /** The other set, when the check was rolled twice. */
  readonly otherDice?: readonly number[];
  /** What the dice made: the total, the natural roll under, or the successes. */
  readonly score: number;
  /** What it was held against: the DC, the target number, or the successes needed. */
  readonly target: number;
  /** Plain text such as "14 + 4 = 18 vs DC 15". */
  readonly text: string;
}

const rank = (outcome: CheckOutcome) => CHECK_OUTCOMES.indexOf(outcome);
const signed = (value: number) => (value < 0 ? `- ${-value}` : `+ ${value}`);

function resolveOnce(
  system: CheckSystem,
  rolls: readonly number[],
  rating: number,
  difficulty: Difficulty,
) {
  if (system.resolution === "pool") {
    const dice = rolls.slice(0, Math.max(0, rating));
    const successes = dice.filter((die) => die >= system.success).length;
    const ones = dice.filter((die) => die === 1).length;
    const need = system.targets[difficulty];
    const outcome: CheckOutcome =
      system.critical?.failure !== undefined &&
      successes === 0 &&
      ones >= system.critical.failure
        ? "critical-failure"
        : successes >= need
          ? system.critical?.success !== undefined &&
            successes >= system.critical.success
            ? "critical-success"
            : "success"
          : system.partial !== undefined &&
              successes >= need - system.partial &&
              successes > 0
            ? "partial-success"
            : "failure";
    return {
      outcome,
      dice,
      score: successes,
      target: need,
      text: `${dice.length}d${system.sides} [${dice.join(", ")}] → ${successes} ≥${system.success} vs ${need}`,
    };
  }
  const { total: natural } = keepAndTotal(system.dice, rolls);
  // Criticals read the dice alone: a fixed bonus in the notation (`2d6+1`)
  // counts toward the result but never makes or breaks a natural roll.
  const raw = natural - system.dice.bonus;
  if (system.resolution === "under") {
    const { percent, shift } = system.targets[difficulty];
    const target = Math.floor((rating * percent) / 100) + shift;
    const outcome: CheckOutcome =
      system.critical?.success !== undefined &&
      raw <= system.critical.success
        ? "critical-success"
        : system.critical?.failure !== undefined &&
            raw >= system.critical.failure
          ? "critical-failure"
          : natural <= target
            ? "success"
            : "failure";
    return {
      outcome,
      dice: [...rolls],
      score: natural,
      target,
      text: `${natural} vs ≤ ${target}`,
    };
  }
  const dc = system.targets[difficulty];
  const total = natural + rating;
  const outcome: CheckOutcome =
    system.critical?.success !== undefined && raw >= system.critical.success
      ? "critical-success"
      : system.critical?.failure !== undefined &&
          raw <= system.critical.failure
        ? "critical-failure"
        : total >= dc
          ? "success"
          : system.partial !== undefined && total >= dc - system.partial
            ? "partial-success"
            : "failure";
  return {
    outcome,
    dice: [...rolls],
    score: total,
    target: dc,
    text: `${natural} ${signed(rating)} = ${total} vs DC ${dc}`,
  };
}

/**
 * The result of one check: the dice decide, the story does not. With an
 * edge the check is resolved with each set of dice and keeps the better
 * (advantage) or the worse (disadvantage) result.
 */
export function resolveSystemCheck(
  system: CheckSystem,
  dice: CheckDice,
  rating: number,
  difficulty: Difficulty,
  edge?: CheckEdge,
): CheckResult {
  const held = clampRating(system, rating);
  const first = resolveOnce(system, dice.rolls, held, difficulty);
  if (!edge || !system.edge || !dice.second)
    return { ...first, difficulty, rating: held };
  const second = resolveOnce(system, dice.second, held, difficulty);
  const lower = system.resolution === "under" ? -1 : 1;
  const better =
    rank(second.outcome) - rank(first.outcome) ||
    lower * (second.score - first.score);
  const secondWins = edge === "advantage" ? better > 0 : better < 0;
  const [kept, other] = secondWins ? [second, first] : [first, second];
  return {
    ...kept,
    difficulty,
    rating: held,
    edge,
    otherDice: other.dice,
    text: `${kept.text} (${edge}; other roll ${other.text})`,
  };
}

/**
 * What one pre-rolled check gives at one difficulty for every rating the
 * system allows, as runs of equal outcomes from the lowest rating up. A
 * roller tells the story this, so the story reads its outcome instead of
 * calculating it.
 */
export function outcomeRuns(
  system: CheckSystem,
  dice: CheckDice,
  difficulty: Difficulty,
  edge?: CheckEdge,
): { from: number; to: number; outcome: CheckOutcome }[] {
  const { min, max } = ratingBounds(system);
  const runs: { from: number; to: number; outcome: CheckOutcome }[] = [];
  for (let rating = min; rating <= max; rating += 1) {
    const { outcome } = resolveSystemCheck(
      system,
      dice,
      rating,
      difficulty,
      edge,
    );
    const last = runs.at(-1);
    if (last && last.outcome === outcome) last.to = rating;
    else runs.push({ from: rating, to: rating, outcome });
  }
  return runs;
}
