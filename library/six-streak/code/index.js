const TARGET = 6;
const GOAL = 10;

export function track(_input, ctx) {
  const cur = ctx.get("progress") ?? { streak: 0, seen: 0, awarded: false };
  if (cur.awarded) return;

  const rolls = ctx.get("covel/dice#rolls");
  if (
    !rolls ||
    rolls.turn !== ctx.turn ||
    rolls.points.length === 0 ||
    rolls.total <= cur.seen
  ) {
    return;
  }

  // Recount from this turn's segment whenever intermediate rolls were missed
  // (mid-game install, uninstall/reinstall, or a summary-only catch-up turn).
  let streak = rolls.total - rolls.points.length === cur.seen ? cur.streak : 0;
  let awarded = false;
  for (const point of rolls.points) {
    streak = point === TARGET ? streak + 1 : 0;
    if (streak >= GOAL) awarded = true;
  }

  ctx.change({
    state: "progress",
    set: { streak, seen: rolls.total, awarded },
    why: "记录本回合掷骰进度",
  });

  if (awarded) {
    return { notice: "隐藏成就：连续十次掷出 6！" };
  }
}
