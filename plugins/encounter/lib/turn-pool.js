/**
 * The plans of the turns this process is running. The tactician plans a
 * round before the story; the hooks run while the story is written, before
 * the plan is committed anywhere, so they read this copy. It is never the
 * record: a turn that is not here is not checked early, and the recorder
 * checks it from its input as always.
 *
 * Each turn also keeps whether the story's `combat.round` was recorded and
 * whether the story was already sent back once for a missing one.
 */
const turns = new Map();
const LIMIT = 500;

const keyOf = (sessionId, turnId) => `${sessionId}\n${turnId}`;

export function rememberPlan(sessionId, turnId, plan) {
  if (!sessionId || !turnId) return;
  const key = keyOf(sessionId, turnId);
  turns.delete(key);
  turns.set(key, { plan });
  while (turns.size > LIMIT) turns.delete(turns.keys().next().value);
}

export function planOf(sessionId, turnId) {
  return turns.get(keyOf(sessionId, turnId))?.plan;
}

/** A tool of this turn recorded the `combat.round` receipt. */
export function markReceipt(sessionId, turnId) {
  const turn = turns.get(keyOf(sessionId, turnId));
  if (turn) turn.receipt = true;
}

/**
 * The plan of a turn whose story should be sent back for a missing receipt:
 * a fight is on, no receipt was recorded and the story was not sent back
 * yet. Marks it sent back, so it happens once a turn.
 */
export function takeMissingReceipt(sessionId, turnId) {
  const turn = turns.get(keyOf(sessionId, turnId));
  if (!turn?.plan?.active || turn.receipt || turn.sentBack) return undefined;
  turn.sentBack = true;
  return turn.plan;
}
