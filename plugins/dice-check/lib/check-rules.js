import { pickLocaleText } from "@covel/plugin-handlers-utils";
import {
  CHECK_EDGES,
  CHECK_OUTCOMES,
  DEFAULT_CHECK_SYSTEM,
  DIFFICULTIES,
  ratingBounds,
  readCheckSystem,
} from "@covel/plugin-handlers-utils/dice";

/**
 * The rules of a dice check, in one place: the world's check system
 * (`check.system@1`, in the `system` namespace) or the default d20 one.
 * The roller explains it to the narrative, the guard checks a receipt
 * against it when it is sent, and the recorder writes the result by it. The
 * dice and the resolution themselves are the SDK's
 * (`@covel/plugin-handlers-utils/dice`), which `tabletop-rules` uses too.
 */

export const SYSTEM_NAMESPACE = "system";
export { DIFFICULTIES };
export const OUTCOMES = CHECK_OUTCOMES;

/**
 * The world's check system, or the default one when the world names none.
 * Data the validator lets through but the SDK cannot read also falls back
 * to the default: a broken rule file must not stop the game.
 *
 * @param {import("@covel/plugin-handlers-utils").PluginFunctionContext} ctx
 * @returns {Promise<import("@covel/plugin-handlers-utils/dice").CheckSystem>}
 */
export async function loadSystem(ctx) {
  const rows = ctx.pluginData?.list
    ? await ctx.pluginData.list(SYSTEM_NAMESPACE)
    : [];
  const read = readCheckSystem(rows[0]?.value);
  return read.ok ? read.system : DEFAULT_CHECK_SYSTEM;
}

/**
 * A rating the system allows. A receipt reports it as `modifier`.
 *
 * @param {import("@covel/plugin-handlers-utils/dice").CheckSystem} system
 * @param {unknown} value
 */
export function isModifier(system, value) {
  const { min, max } = ratingBounds(system);
  return Number.isInteger(value) && value >= min && value <= max;
}

/** @param {unknown} value */
export function isDifficulty(value) {
  return typeof value === "string" && DIFFICULTIES.includes(value);
}

/** An edge a receipt may report: none, advantage or disadvantage. @param {unknown} value */
export function isEdge(value) {
  return value === undefined || CHECK_EDGES.includes(value);
}

/**
 * A rating as the story reads it: signed for a modifier that is added to
 * dice, plain for a skill value or a number of dice.
 *
 * @param {import("@covel/plugin-handlers-utils/dice").CheckSystem} system
 * @param {number} value
 */
export function ratingText(system, value) {
  return system.resolution === "total" && value > 0 ? `+${value}` : `${value}`;
}

/**
 * What the story calls a rating in this system.
 *
 * @param {import("@covel/plugin-handlers-utils/dice").CheckSystem} system
 * @param {string | undefined} locale
 */
export function ratingWord(system, locale) {
  if (system.resolution === "pool")
    return pickLocaleText(locale, "骰数", "dice");
  if (system.resolution === "under")
    return pickLocaleText(locale, "能力值", "rating");
  return pickLocaleText(locale, "修正", "modifier");
}

/**
 * The target of a difficulty, for people: "DC 15", "≤ 50%", "3 successes".
 *
 * @param {import("@covel/plugin-handlers-utils/dice").CheckSystem} system
 * @param {import("@covel/plugin-handlers-utils/dice").Difficulty} difficulty
 */
export function targetText(system, difficulty) {
  if (system.resolution === "total") return `DC ${system.targets[difficulty]}`;
  if (system.resolution === "pool")
    return `${system.targets[difficulty]} × ≥${system.success}`;
  const { percent, shift } = system.targets[difficulty];
  return `≤ ${percent}%${shift ? (shift > 0 ? ` +${shift}` : ` ${shift}`) : ""}`;
}
