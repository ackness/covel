import { pickLocaleText } from "@covel/plugin-handlers-utils";
import { takeMissingReceipt } from "../lib/turn-pool.js";

/** Whether a submitted output is a story: prose segments or narrative text. */
function isStory(output) {
  return (
    Array.isArray(output?.segments) ||
    typeof output?.narrativeOutput === "string"
  );
}

/**
 * Send the story back once when a fight is on and it submits without the
 * round's `combat.round` receipt. Without the receipt nothing of the round
 * is recorded. When the second submission still has none, it is accepted:
 * the round is not played this turn and the next turn plans it again.
 */
export default function requireRound(ctx, payload) {
  if (payload.correction || !isStory(payload.output))
    return { action: "continue" };
  const plan = takeMissingReceipt(ctx.sessionId, ctx.turnId);
  if (!plan) return { action: "continue" };
  return {
    action: "continue",
    replace: {
      correction: pickLocaleText(
        ctx.locale,
        `正在战斗（第 ${plan.round} 轮），但这一回合没有发送 \`combat.round\`，这一轮什么都不会记录。先按战斗说明发送一次 \`combat.round\`（主角不行动时省略 \`attack\` 和 \`use\`，敌人照样攻击），再按记录的结果改写正文并重新提交。`,
        `A fight is on (round ${plan.round}), but this turn sent no \`combat.round\`, so nothing of the round is recorded. Emit \`combat.round\` once as the fight note says (omit \`attack\` and \`use\` when the player does not act; the foes still attack), then rewrite the prose to the recorded result and submit it again.`,
      ),
    },
  };
}
