import { pickLocaleText } from "@covel/plugin-handlers-utils";
import { resolutionLines } from "../lib/note.js";
import { playerAttack, receiptProblem, resolveRound } from "../lib/rules.js";
import { markReceipt, planOf } from "../lib/turn-pool.js";

const TOPIC = "combat.round";

function recorded(result) {
  return [result.parsedResult?.events, result.emittedEvents].some(
    (events) =>
      Array.isArray(events) &&
      events.some((event) => event && event.topic === TOPIC),
  );
}

/**
 * Once the story's `combat.round` is recorded, tell the story what the round
 * comes to: which foes fall or flee, which of the later foes still attack and
 * the hit points at the end. The note lists every case before the story
 * chooses; this is the one it chose, so the prose can follow it exactly.
 * It only rewrites what the model reads; the recorder writes.
 */
export default function roundResult(ctx, payload) {
  const result = payload.result;
  if (payload.toolCall?.name !== "emit-event" || result?.success !== true)
    return { action: "continue" };
  if (!recorded(result)) return { action: "continue" };
  const plan = planOf(ctx.sessionId, ctx.turnId);
  if (!plan) return { action: "continue" };
  markReceipt(ctx.sessionId, ctx.turnId);
  let receipt;
  try {
    receipt = JSON.parse(payload.toolCall.arguments)?.data;
  } catch {
    return { action: "continue" };
  }
  if (receiptProblem(plan, receipt)) return { action: "continue" };
  if (
    plan.active &&
    receipt.attack &&
    playerAttack(plan, receipt.attack).hit !== receipt.attack.hit
  )
    return { action: "continue" };
  const t = (zh, en) => pickLocaleText(ctx.locale, zh, en);
  const lines = resolutionLines(resolveRound(plan, receipt), t);
  if (lines.length === 0) return { action: "continue" };
  const text = [
    t(
      "回执已记录。按这个结果写正文：",
      "The receipt is recorded. Write the prose to this result:",
    ),
    ...lines,
  ].join("\n");
  const original = typeof result.result === "string" ? result.result : "";
  let envelope;
  try {
    envelope = JSON.parse(original);
  } catch {
    envelope = undefined;
  }
  const rewritten =
    envelope && typeof envelope === "object" && !Array.isArray(envelope)
      ? JSON.stringify({ ...envelope, combatResult: text })
      : `${original}\n\n${text}`;
  return {
    action: "continue",
    replace: { result: { ...result, result: rewritten } },
  };
}
