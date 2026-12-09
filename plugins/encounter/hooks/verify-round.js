import { playerAttack, receiptProblem } from "../lib/rules.js";
import { planOf } from "../lib/turn-pool.js";

const TOPIC = "combat.round";

/**
 * Check a `combat.round` receipt against this turn's plan when the story
 * sends it. A receipt the recorder would refuse is sent back with the reason
 * and, for an attack, what the dice give, so the story can correct it and
 * write the prose to the right result. It only guards; the recorder writes.
 */
export default function verifyRound(ctx, payload) {
  if (payload.toolCall.name !== "emit-event") return { action: "continue" };
  let args;
  try {
    args = JSON.parse(payload.toolCall.arguments);
  } catch {
    return { action: "continue" };
  }
  if (args?.topic !== TOPIC) return { action: "continue" };
  const plan = planOf(ctx.sessionId, ctx.turnId);
  if (!plan) return { action: "continue" };
  const receipt = args.data;
  const problem = receiptProblem(plan, receipt);
  if (problem)
    return {
      action: "abort",
      reason: `combat.round was not sent: ${problem}. Send it again with the fix.`,
    };
  if (plan.active && receipt.attack) {
    const result = playerAttack(plan, receipt.attack);
    if (result.hit !== receipt.attack.hit)
      return {
        action: "abort",
        reason: `combat.round was not sent: the attack on ${receipt.attack.target} with ${receipt.attack.attribute}${receipt.attack.edge ? ` (${receipt.attack.edge})` : ""} ${result.hit ? `hits for ${result.damage}` : "misses"} (${result.text}), so hit is ${result.hit}. Send it again with hit: ${result.hit}, then write the prose to that result.`,
      };
  }
  return { action: "continue" };
}
