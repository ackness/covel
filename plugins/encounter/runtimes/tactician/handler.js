import { loadPlan } from "../../lib/plan.js";
import { storyNote } from "../../lib/note.js";
import { rememberPlan } from "../../lib/turn-pool.js";

/**
 * Plan this turn's fighting before the story: the foes the story may start a
 * fight with, or this round of the fight on, with its dice rolled. The story
 * reads the note through `story-context@1`; the guard and the recorder judge
 * its `combat.round` receipt by the same plan.
 */
export default async function handler(ctx) {
  const plan = await loadPlan(ctx);
  if (!plan)
    return { outcome: "success", value: { plan: null, storyContext: null } };
  rememberPlan(ctx.sessionId, ctx.turnId, plan);
  return {
    outcome: "success",
    value: { plan, storyContext: storyNote(plan, ctx.locale) },
  };
}
