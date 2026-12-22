const TARGETS = {
  easy: 8,
  normal: 12,
  hard: 16,
};

export function check({ difficulty = "normal", bonus = 0 }, ctx) {
  const target = TARGETS[difficulty] ?? TARGETS.normal;
  const roll = ctx.random(20);
  const total = roll + bonus;
  let outcome = "failure";
  if (roll === 20 || total >= target + 5) outcome = "great success";
  else if (total >= target) outcome = "success";
  else if (roll !== 1 && total >= target - 3) outcome = "success at a cost";

  const prev = ctx.get("rolls") ?? { turn: 0, points: [], total: 0 };
  const points = prev.turn === ctx.turn ? [...prev.points, roll] : [roll];
  ctx.change({
    state: "rolls",
    set: { turn: ctx.turn, points, total: prev.total + 1 },
    why: `检定掷出 ${roll}`,
  });
  return { roll, total, target, outcome };
}
