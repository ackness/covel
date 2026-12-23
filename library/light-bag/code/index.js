const LIMIT = 1000;

const weightOf = (thing) =>
  typeof thing.weight === "number" && thing.weight >= 0
    ? thing.weight
    : undefined;

const grams = (held) =>
  held.reduce((sum, thing) => sum + thing.count * (weightOf(thing) ?? 0), 0);

// Applies to every affected person (player and characters, including hidden ones).
// Whoever is over the limit already, like a merchant with a full stock, may still
// be paid and trade; only the exchange that takes somebody over it is refused.
export function limit({ before, after }) {
  const next = grams(after);
  if (next > LIMIT && grams(before) <= LIMIT) {
    return `最多背 ${LIMIT} 克（将达 ${next} 克），请先放下些东西。`;
  }
}

export function weigh(_input, ctx) {
  const held = ctx.held("player");
  const unknown = held
    .filter((thing) => weightOf(thing) === undefined)
    .map((thing) => thing.name);
  return { grams: grams(held), limit: LIMIT, unknown };
}
