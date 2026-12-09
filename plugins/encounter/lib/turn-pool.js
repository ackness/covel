/**
 * The plans of the turns this process is running. The tactician plans a
 * round before the story; the receipt guard runs while the story is written,
 * before the plan is committed anywhere, so it reads this copy. It is never
 * the record: a turn that is not here is not checked early, and the
 * recorder checks it from its input as always.
 */
const plans = new Map();
const LIMIT = 500;

const keyOf = (sessionId, turnId) => `${sessionId}\n${turnId}`;

export function rememberPlan(sessionId, turnId, plan) {
  if (!sessionId || !turnId) return;
  const key = keyOf(sessionId, turnId);
  plans.delete(key);
  plans.set(key, plan);
  while (plans.size > LIMIT) plans.delete(plans.keys().next().value);
}

export function planOf(sessionId, turnId) {
  return plans.get(keyOf(sessionId, turnId));
}
