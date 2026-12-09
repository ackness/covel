import { translate } from "@covel/plugin-handlers-utils";
import { rollDice } from "@covel/plugin-handlers-utils/dice";
import { parseDiceNotation } from "./dice.js";

function invalidMessage(code, ctx) {
  if (code === "invalid-count")
    return translate(ctx, "Dice count must be between 1 and 100.");
  if (code === "invalid-sides")
    return translate(ctx, "Die sides must be between 2 and 1000.");
  if (code === "invalid-keep")
    return translate(ctx, "Keep at least one die and no more than you roll.");
  if (code === "invalid-bonus")
    return translate(ctx, "The bonus must be between -10000 and 10000.");
  return translate(
    ctx,
    "Enter dice like 2d6, 2d20kh1 or 3d6+2: number of dice, d, number of sides, then optionally kh or kl and how many dice to keep, and a bonus.",
  );
}

/**
 * Player-facing `/roll` command action.
 *
 * @param {{ args?: { notation?: unknown } } | unknown} payload
 * @param {import("@covel/plugin-handlers-utils").PluginMessageContext} ctx
 */
export default async function roll(payload, ctx) {
  const body = payload && typeof payload === "object" ? payload : {};
  const args = body.args && typeof body.args === "object" ? body.args : {};
  const parsed = parseDiceNotation(args.notation);
  if (!parsed.ok) {
    return {
      ok: false,
      message: invalidMessage(parsed.code, ctx),
      data: { code: parsed.code },
    };
  }

  const result = rollDice(parsed.spec, ctx.random.int);
  const joined = result.rolls.join(", ");
  const message = translate(ctx, "{notation}: {rolls} (total {total})", {
    notation: result.notation,
    rolls: joined,
    total: result.total,
  });
  return { ok: true, message, data: result };
}
