import { z } from "zod";

export const DIFFICULTIES = ["easy", "normal", "hard", "extreme"] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];
export type Edge = "none" | "advantage" | "disadvantage";
export type Outcome = "critical-success" | "success" | "cost" | "failure" | "critical-failure";
export type DiceSpec = { count: number; sides: number; keep?: { mode: "kh" | "kl"; count: number }; bonus: number };

const DICE_RE = /^(\d{1,3})d(\d{1,4})(?:(kh|kl)(\d{1,3}))?([+-]\d{1,4})?$/i;

/** Parses NdS[khK|klK][+/-B] dice notation within safe bounds. */
export function parseDice(text: string): DiceSpec | null {
  const m = DICE_RE.exec(text.trim());
  if (!m) return null;
  const [count, sides, bonus] = [Number(m[1]), Number(m[2]), m[5] ? Number(m[5]) : 0];
  const mode = m[3]?.toLowerCase() as "kh" | "kl" | undefined;
  const keepCount = m[4] ? Number(m[4]) : undefined;
  if (count < 1 || count > 100 || sides < 2 || sides > 1000 || Math.abs(bonus) > 1000) return null;
  if (mode && (!keepCount || keepCount < 1 || keepCount > count)) return null;
  return { count, sides, ...(mode && keepCount ? { keep: { mode, count: keepCount } } : {}), bonus };
}

export function rollDice(spec: DiceSpec, random: () => number) {
  const rolls = Array.from({ length: spec.count }, () => 1 + Math.floor(random() * spec.sides));
  const kept = spec.keep
    ? [...rolls].sort((a, b) => (spec.keep!.mode === "kh" ? b - a : a - b)).slice(0, spec.keep.count)
    : rolls;
  const natural = kept.reduce((sum, n) => sum + n, 0);
  return { rolls, kept, natural, total: natural + spec.bonus };
}

const diceSchema = z.string().trim().refine((s) => parseDice(s) !== null, "invalid dice notation such as 1d20 or 2d6+1");
const targetInt = z.int().min(1).max(1000);
const totalTargets = z
  .strictObject({ easy: targetInt, normal: targetInt, hard: targetInt, extreme: targetInt.optional() })
  .refine(({ easy, normal, hard, extreme }) => easy <= normal && normal <= hard && (extreme === undefined || hard <= extreme), "targets must not get easier");
const underEntry = z.union([targetInt, z.strictObject({ percent: z.int().min(1).max(200).default(100), shift: z.int().min(-100).max(100).default(0) })]);
type UnderEntry = z.infer<typeof underEntry>;
const criticalSchema = z.strictObject({ success: targetInt.optional(), failure: targetInt.optional() }).optional();

function underTarget(t: { easy: UnderEntry; normal: UnderEntry; hard: UnderEntry; extreme?: UnderEntry }, base: number, d: Difficulty, rating = base): number {
  const resolve = (e: UnderEntry) => Math.max(1, typeof e === "number" ? e + (rating - base) : Math.floor((rating * e.percent) / 100) + e.shift);
  if (d !== "extreme") return resolve(t[d]);
  if (t.extreme !== undefined) return resolve(t.extreme);
  if (typeof t.hard === "number" && typeof t.normal === "number") return Math.max(1, resolve(t.hard) - Math.max(1, t.normal - t.hard));
  return resolve({ percent: 20, shift: 0 });
}

const d20Schema = z.strictObject({
  kind: z.literal("d20"),
  dice: diceSchema.default("1d20"),
  targets: totalTargets.default({ easy: 7, normal: 11, hard: 15, extreme: 19 }),
  edge: z.boolean().default(true),
  partial: z.int().min(0).max(100).default(0),
  critical: criticalSchema,
});

const percentileSchema = z
  .strictObject({
    kind: z.literal("percentile"),
    dice: diceSchema.default("1d100"),
    base: targetInt.default(50),
    targets: z
      .strictObject({
        easy: underEntry.default({ percent: 150, shift: 0 }),
        normal: underEntry.default({ percent: 100, shift: 0 }),
        hard: underEntry.default({ percent: 50, shift: 0 }),
        extreme: underEntry.optional(),
      })
      .default({ easy: { percent: 150, shift: 0 }, normal: { percent: 100, shift: 0 }, hard: { percent: 50, shift: 0 }, extreme: { percent: 20, shift: 0 } }),
    edge: z.boolean().default(true),
    partial: z.int().min(0).max(100).default(0),
    critical: criticalSchema,
  })
  .refine(({ targets, base }) => {
    const [e, n, h, x] = DIFFICULTIES.map((d) => underTarget(targets, base, d));
    return e! >= n! && n! >= h! && h! >= x!;
  }, "targets must not get easier");

const poolSchema = z
  .strictObject({
    kind: z.literal("pool"),
    dice: z.int().min(1).max(100).default(3),
    sides: z.int().min(2).max(100).default(10),
    success: z.int().min(2).max(100).default(8),
    targets: totalTargets.default({ easy: 1, normal: 2, hard: 3, extreme: 4 }),
    edge: z.enum(["off", "dice", "reroll"]).default("dice"),
    partial: z.int().min(0).max(10).default(0),
    critical: criticalSchema,
  })
  .refine(({ sides, success }) => success <= sides, "success threshold cannot exceed die sides");

export const systemSchema = z.discriminatedUnion("kind", [d20Schema, percentileSchema, poolSchema]);
export type CheckSystem = z.infer<typeof systemSchema>;

/** Matches V3's original 1d20 rules when a world specifies no custom system. */
export const DEFAULT_SYSTEM: CheckSystem = {
  kind: "d20",
  dice: "1d20",
  targets: { easy: 7, normal: 11, hard: 15, extreme: 19 },
  edge: true,
  partial: 3,
};

export const stepDifficulty = (base: Difficulty, extra: number): Difficulty =>
  DIFFICULTIES[Math.max(0, Math.min(DIFFICULTIES.length - 1, DIFFICULTIES.indexOf(base) + extra))]!;

const totalTarget = (t: z.infer<typeof totalTargets>, d: Difficulty) =>
  d === "extreme" ? (t.extreme ?? t.hard + Math.max(1, t.hard - t.normal)) : t[d];

const pick = <T>(pair: [T, T], edge: Edge, better: (a: T, b: T) => boolean) =>
  (edge === "advantage" ? better(pair[0], pair[1]) : !better(pair[0], pair[1])) ? pair[0] : pair[1];

export type ResolvedCheck = {
  baseTarget: number;
  target: number;
  outcome: Outcome;
  diceText: string;
  hits?: number;
  edgeHint: "" | "higher" | "lower" | "plus_die" | "minus_die";
};

export function formatRoll(rolls: number[], total: number, bonus: number, rating: number): string {
  if (rolls.length === 1 && bonus === 0 && rating === 0) return String(total);
  const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`);
  return `${total} (${rolls.join("+")}${bonus ? signed(bonus) : ""}${rating ? signed(rating) : ""})`;
}

/** Resolves one check under the world's rules; optional `rating` prepares for C4 attributes. */
export function resolveCheck(system: CheckSystem, base: Difficulty, effective: Difficulty, edge: Edge, random: () => number, rating?: number): ResolvedCheck {
  if (system.kind === "pool") {
    const [baseTarget, target] = [totalTarget(system.targets, base), totalTarget(system.targets, effective)];
    const active = system.edge === "off" ? "none" : edge;
    const delta = system.edge === "dice" ? (active === "advantage" ? 1 : active === "disadvantage" ? -1 : 0) : 0;
    const count = Math.min(100, Math.max(1, (rating ?? system.dice) + delta));
    const once = () => {
      const rolls = Array.from({ length: count }, () => 1 + Math.floor(random() * system.sides));
      return { rolls, hits: rolls.filter((r) => r >= system.success).length, ones: rolls.filter((r) => r === 1).length };
    };
    const attempts = system.edge === "reroll" && active !== "none" ? [once(), once()] : [once()];
    const chosen = attempts.length === 2 ? pick([attempts[0]!, attempts[1]!], active, (a, b) => (a.hits !== b.hits ? a.hits > b.hits : a.ones <= b.ones)) : attempts[0]!;
    const { critical: c, partial } = system;
    const outcome: Outcome =
      chosen.hits >= target && c?.success !== undefined && chosen.hits >= c.success ? "critical-success"
      : chosen.hits >= target ? "success"
      : chosen.hits === 0 && c?.failure !== undefined && chosen.ones >= c.failure ? "critical-failure"
      : partial > 0 && chosen.hits > 0 && chosen.hits >= target - partial ? "cost"
      : "failure";
    const edgeHint = active === "none" ? "" : system.edge === "dice" ? (active === "advantage" ? "plus_die" : "minus_die") : active === "advantage" ? "higher" : "lower";
    return { baseTarget, target, outcome, diceText: attempts.map((a) => a.rolls.join(", ")).join(" / "), hits: chosen.hits, edgeHint };
  }

  const spec = parseDice(system.dice)!;
  const active = system.edge ? edge : "none";
  const under = system.kind === "percentile";
  const mod = under ? 0 : (rating ?? 0);
  const attempts = active === "none" ? [rollDice(spec, random)] : [rollDice(spec, random), rollDice(spec, random)];
  const better = (a: ReturnType<typeof rollDice>, b: ReturnType<typeof rollDice>) => {
    const [sa, sb] = [a.total + mod, b.total + mod];
    return under ? (sa !== sb ? sa <= sb : a.natural <= b.natural) : sa !== sb ? sa >= sb : a.natural >= b.natural;
  };
  const chosen = attempts.length === 2 ? pick([attempts[0]!, attempts[1]!], active, better) : attempts[0]!;
  const [baseTarget, target] = under
    ? [underTarget(system.targets, system.base, base, rating ?? system.base), underTarget(system.targets, system.base, effective, rating ?? system.base)]
    : [totalTarget(system.targets, base), totalTarget(system.targets, effective)];
  const total = chosen.total + mod;
  const { critical: c, partial } = system;
  const outcome: Outcome = under
    ? c?.success !== undefined && chosen.natural <= c.success ? "critical-success"
    : c?.failure !== undefined && chosen.natural >= c.failure ? "critical-failure"
    : total <= target ? "success"
    : partial > 0 && total <= target + partial ? "cost" : "failure"
    : c?.success !== undefined && chosen.natural >= c.success ? "critical-success"
    : c?.failure !== undefined && chosen.natural <= c.failure ? "critical-failure"
    : total >= target ? "success"
    : partial > 0 && total >= target - partial ? "cost" : "failure";
  const edgeHint = active === "none" ? "" : (active === "advantage") !== under ? "higher" : "lower";
  const diceText = attempts.length === 1 ? formatRoll(chosen.rolls, total, spec.bonus, mod) : attempts.map((a) => String(a.total + mod)).join(" / ");
  return { baseTarget, target, outcome, diceText, edgeHint };
}
