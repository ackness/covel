/**
 * Synchronous trigger execution: single eligibility authority, atomic forked
 * outcomes, chance draws, condition chaining with immediate reset sync,
 * post-story spoiler deferral via `held`, every-turn triggers, handover
 * protection, and async onTurnEnd hooks.
 */
import { invokeTurnEnd, type AbilityEnv } from "../agents/ability.js";
import {
  canonicalHolder,
  cmpRef,
  type Draft,
  type HeldTrigger,
} from "../state/index.js";
import {
  PLAYER,
  type Actor,
  type EventBasis,
  type Give,
  type Outcome,
  type TriggerAction,
  type TriggerItem,
} from "../types.js";
import { evaluateCondition } from "./eval.js";

export type TriggerExecutionResult = "fired" | "missed" | "refused" | "skipped";

export interface CheckTriggerOptions {
  /** Check `when` condition (default true; false when running a `held` trigger). */
  readonly checkWhen?: boolean;
  /** Require `status.held === undefined` (default true; false when running a `held` trigger). */
  readonly checkNotHeld?: boolean;
  /** Require `status.armed` (condition triggers only). */
  readonly checkArmed?: boolean;
  /** Specific outcome index to check; when omitted, checks whether any outcome can run. */
  readonly outcomeIndex?: number;
}

export type GiveEventMatchKind =
  | "eligible"
  | "held"
  | "fired"
  | "missed"
  | "refused";

export interface GiveEventMatch {
  readonly trigger: TriggerItem;
  readonly kind: GiveEventMatchKind;
}

export const outcomeHasEnd = (outcome: Outcome): boolean =>
  outcome.do.some((a) => a.kind === "end");

export const hasStoryThisTurn = (draft: Draft): boolean =>
  draft.state.stories.some((s) => s.turn === draft.turn);

export const isConditionTrigger = (t: TriggerItem): boolean =>
  t.event === undefined &&
  t.repeat !== "every-turn" &&
  t.forbid === undefined;

export const isEveryTurnTrigger = (t: TriggerItem): boolean =>
  t.repeat === "every-turn" && t.forbid === undefined;

export const isEventTrigger = (t: TriggerItem): boolean =>
  t.event !== undefined;

export const isForbidTrigger = (t: TriggerItem): boolean =>
  t.forbid !== undefined;

/**
 * Single authority for whether a trigger (or one of its outcomes) can execute
 * right now. Returns a reason when it cannot, or undefined when eligible.
 */
export function triggerIneligibleReason(
  trigger: TriggerItem,
  draft: Draft,
  opts: CheckTriggerOptions = {},
): string | undefined {
  const status = draft.triggerStatus(trigger.ref);
  if (opts.checkNotHeld !== false && status.held !== undefined) {
    return 'this event is held from an earlier turn; settle it under "held"';
  }
  if (status.handled?.turn === draft.turn) {
    return "already handled this turn";
  }
  if (opts.checkArmed && !status.armed) {
    return "waiting for its condition to become false before firing again";
  }
  if (trigger.repeat === "once" && status.firedEver) {
    return "already took effect once";
  }
  if (
    opts.checkWhen !== false &&
    trigger.when &&
    evaluateCondition(trigger.when, draft, trigger.package) !== true
  ) {
    return "its precondition does not hold right now";
  }
  if (opts.outcomeIndex !== undefined) {
    const outcome = trigger.outcomes[opts.outcomeIndex];
    if (!outcome) return "no such outcome";
    if (outcomeHasEnd(outcome) && draft.state.ending !== undefined) {
      return "the game already has an ending";
    }
  } else if (
    trigger.outcomes.length === 0 ||
    (draft.state.ending !== undefined && trigger.outcomes.every(outcomeHasEnd))
  ) {
    return "the game already has an ending";
  }
  return undefined;
}

/**
 * True when running `actions` after the turn's story would expose a reveal,
 * an ending, or a currently-secret thing given to the player before the host
 * can narrate it. Shared with the judge.
 */
export function outcomeSpoils(
  actions: readonly TriggerAction[],
  draft: Draft,
): boolean {
  for (const action of actions) {
    if (
      action.kind === "reveal" &&
      !draft.state.revealed.includes(action.item)
    )
      return true;
    if (action.kind === "end") return true;
    if (
      action.kind === "give" &&
      canonicalHolder(action.to, draft.state) === PLAYER
    ) {
      const thing = draft.library.items.get(action.thing);
      if (thing?.type === "thing" && thing.secret) return true;
    }
  }
  return false;
}

/** True when an event trigger can currently take place on `draft`. */
export const isEventTriggerEligible = (
  t: TriggerItem,
  draft: Draft,
): boolean => isEventTrigger(t) && triggerIneligibleReason(t, draft) === undefined;

export function eligibleEventTriggers(draft: Draft): TriggerItem[] {
  return [...draft.library.items.values()]
    .filter(
      (i): i is TriggerItem =>
        i.type === "trigger" && isEventTriggerEligible(i, draft),
    )
    .sort((a, b) => cmpRef(a.ref, b.ref));
}

export function heldEventTriggers(
  draft: Draft,
): { readonly trigger: TriggerItem; readonly held: HeldTrigger }[] {
  const out: { readonly trigger: TriggerItem; readonly held: HeldTrigger }[] =
    [];
  for (const item of draft.library.items.values()) {
    if (item.type !== "trigger" || !isEventTrigger(item)) continue;
    const held = draft.triggerStatus(item.ref).held;
    if (held) out.push({ trigger: item, held });
  }
  out.sort((a, b) => cmpRef(a.trigger.ref, b.trigger.ref));
  return out;
}

export function activeForbidTriggers(draft: Draft): TriggerItem[] {
  return [...draft.library.items.values()]
    .filter(
      (i): i is TriggerItem =>
        i.type === "trigger" &&
        isForbidTrigger(i) &&
        i.when !== undefined &&
        evaluateCondition(i.when, draft, i.package) === true,
    )
    .sort((a, b) => cmpRef(a.ref, b.ref));
}

/** Outcomes of a trigger that can still execute given the current ending/once state. */
function activeOutcomesForGiveCheck(
  item: TriggerItem,
  kind: GiveEventMatchKind,
  draft: Draft,
): readonly Outcome[] {
  const status = draft.triggerStatus(item.ref);
  // Already settled this turn: match the exact outcome that was judged (even if it ended the game).
  if (kind === "fired" || kind === "missed" || kind === "refused") {
    const idx = status.handled?.outcome ?? 0;
    const chosen = item.outcomes[idx];
    return chosen ? [chosen] : [];
  }
  if (item.repeat === "once" && status.firedEver) return [];
  const canRun = (o: Outcome) =>
    !(outcomeHasEnd(o) && draft.state.ending !== undefined);
  if (kind === "held" && status.held?.outcome !== undefined) {
    const chosen = item.outcomes[status.held.outcome];
    return chosen && canRun(chosen) ? [chosen] : [];
  }
  return item.outcomes.filter(canRun);
}

function outcomesMatchGives(
  outcomes: readonly Outcome[],
  effective: readonly Give[],
  draft: Draft,
): boolean {
  return outcomes.some((outcome) =>
    outcome.do.some(
      (action) =>
        action.kind === "give" &&
        effective.some(
          (g) =>
            action.thing === g.thing &&
            canonicalHolder(action.from, draft.state) ===
              canonicalHolder(g.from, draft.state) &&
            canonicalHolder(action.to, draft.state) ===
              canonicalHolder(g.to, draft.state),
        ),
    ),
  );
}

/**
 * Finds event triggers whose executable outcomes contain a `give` with the same
 * thing, from and to as any transfer in `gives`, among triggers that are
 * currently eligible, still held, or already handled this turn (fired, missed,
 * refused — never dropped).
 */
export function findMatchingGiveEvents(
  gives: readonly Give[],
  draft: Draft,
): GiveEventMatch[] {
  const effective = gives.filter((g) => g.from !== g.to);
  if (effective.length === 0) return [];

  const matches: GiveEventMatch[] = [];
  for (const item of draft.library.items.values()) {
    if (item.type !== "trigger" || !isEventTrigger(item)) continue;
    const status = draft.triggerStatus(item.ref);
    const thisTurn =
      status.handled?.turn === draft.turn ? status.handled.status : undefined;
    if (thisTurn === "dropped") continue;

    let kind: GiveEventMatchKind | undefined;
    if (status.held !== undefined) kind = "held";
    else if (
      thisTurn === "fired" ||
      thisTurn === "missed" ||
      thisTurn === "refused"
    )
      kind = thisTurn;
    else if (triggerIneligibleReason(item, draft) === undefined)
      kind = "eligible";
    if (!kind) continue;

    const outcomes = activeOutcomesForGiveCheck(item, kind, draft);
    if (outcomesMatchGives(outcomes, effective, draft))
      matches.push({ trigger: item, kind });
  }
  matches.sort((a, b) => cmpRef(a.trigger.ref, b.trigger.ref));
  return matches;
}

/**
 * Finds any event trigger (regardless of current eligibility or status) with a
 * `give` matching the same thing, from and to as any transfer in `gives`.
 * Used when the keeper catches up an earlier turn's story so old transfers
 * belonging to an event are never recorded single-sided or turned into stale `held`.
 */
export function findAnyGiveEvents(
  gives: readonly Give[],
  draft: Draft,
): TriggerItem[] {
  const effective = gives.filter((g) => g.from !== g.to);
  if (effective.length === 0) return [];

  const matches: TriggerItem[] = [];
  for (const item of draft.library.items.values()) {
    if (item.type !== "trigger" || !isEventTrigger(item)) continue;
    if (outcomesMatchGives(item.outcomes, effective, draft)) matches.push(item);
  }
  matches.sort((a, b) => cmpRef(a.ref, b.ref));
  return matches;
}

/**
 * Handles one trigger outcome atomically in the contract order:
 * eligibility check -> chance draw -> forked do.
 */
export function executeTriggerOutcome(
  trigger: TriggerItem,
  outcomeIndex: number,
  draft: Draft,
  random: () => number,
  opts: {
    readonly basis?: EventBasis;
    readonly checkWhen?: boolean;
    readonly checkNotHeld?: boolean;
  } = {},
): TriggerExecutionResult {
  if (
    triggerIneligibleReason(trigger, draft, {
      outcomeIndex,
      checkWhen: opts.checkWhen,
      checkNotHeld: opts.checkNotHeld,
    }) !== undefined
  )
    return "skipped";

  const outcome = trigger.outcomes[outcomeIndex]!;
  const multi = trigger.outcomes.length > 1;
  const meta = {
    ...(multi ? { outcome: outcomeIndex } : {}),
    ...(opts.basis ? { basis: opts.basis } : {}),
  };

  if (trigger.chance !== undefined && random() >= trigger.chance) {
    draft.push({
      type: "trigger",
      trigger: trigger.ref,
      status: "missed",
      ...meta,
    });
    return "missed";
  }

  const sub = draft.fork();
  const actor: Actor = { kind: "trigger", ref: trigger.ref };
  const gives = outcome.do.filter(
    (a): a is Extract<TriggerAction, { kind: "give" }> => a.kind === "give",
  );
  let gave = false;
  let failureReason: string | undefined;

  for (const action of outcome.do) {
    if (action.kind === "give") {
      if (gave) continue;
      gave = true;
      const res = sub.give(actor, {
        gives: gives.map(({ thing, from, to, count }) => ({
          thing,
          from,
          to,
          count,
        })),
        why: trigger.secret ? "" : trigger.name,
      });
      if (typeof res === "string") {
        failureReason = res;
        break;
      }
      continue;
    }
    if (action.kind === "set" || action.kind === "add") {
      const res = sub.change(actor, {
        state: action.state,
        ...(action.kind === "set"
          ? { set: action.value }
          : { add: action.value }),
        why: trigger.secret ? "" : trigger.name,
      });
      if (typeof res === "string") {
        failureReason = res;
        break;
      }
      continue;
    }
    if (action.kind === "tell") {
      sub.push({ type: "tell", from: trigger.ref, text: action.text });
      continue;
    }
    if (action.kind === "reveal") {
      const target = sub.library.items.get(action.item);
      if (!target) {
        failureReason = `unknown item "${action.item}"`;
        break;
      }
      // Record reveal once per item even if an earlier give already cleared `secret`.
      if (!sub.state.revealed.includes(target.ref)) {
        sub.push({ type: "reveal", by: actor, item: target.ref });
      }
      continue;
    }
    if (action.kind === "end") {
      if (sub.state.ending !== undefined) {
        failureReason = "the game already has an ending";
        break;
      }
      sub.push({ type: "end", by: actor, text: action.text });
    }
  }

  if (failureReason !== undefined) {
    // Keep child diagnostics (e.g. a throwing guard) while rolling back effects.
    draft.problems.push(...sub.problems);
    draft.push({
      type: "trigger",
      trigger: trigger.ref,
      status: "refused",
      ...meta,
      reason: failureReason,
    });
    if (!isEventTrigger(trigger)) {
      draft.problems.push({
        level: "notice",
        package: trigger.package,
        item: trigger.ref,
        message: `Trigger "${trigger.ref}" refused: ${failureReason}`,
      });
    }
    return "refused";
  }

  draft.push({
    type: "trigger",
    trigger: trigger.ref,
    status: "fired",
    ...meta,
  });
  draft.absorb(sub);
  return "fired";
}

/** Logs `reset` for every disarmed, repeatable condition trigger whose `when` is now false. */
function syncConditionResets(
  draft: Draft,
  triggers?: readonly TriggerItem[],
): void {
  const list =
    triggers ??
    [...draft.library.items.values()]
      .filter(
        (i): i is TriggerItem => i.type === "trigger" && isConditionTrigger(i),
      )
      .sort((a, b) => cmpRef(a.ref, b.ref));
  for (const t of list) {
    const status = draft.triggerStatus(t.ref);
    if (status.armed || (t.repeat === "once" && status.firedEver)) continue;
    if (evaluateCondition(t.when!, draft, t.package) === false) {
      draft.push({ type: "trigger", trigger: t.ref, status: "reset" });
    }
  }
}

/**
 * Executes non-event triggers (condition and `every-turn`) that were held after
 * the previous story because they would have spoiled it. Does not re-check
 * `when`, but still enforces `once` and single-ending before drawing and running.
 */
export function runHeldNonEventTriggers(
  draft: Draft,
  random: () => number,
): void {
  const held = [...draft.library.items.values()]
    .filter(
      (i): i is TriggerItem =>
        i.type === "trigger" &&
        !isEventTrigger(i) &&
        draft.triggerStatus(i.ref).held !== undefined,
    )
    .sort((a, b) => cmpRef(a.ref, b.ref));

  for (const t of held) {
    if (
      triggerIneligibleReason(t, draft, {
        checkWhen: false,
        checkNotHeld: false,
        outcomeIndex: 0,
      }) !== undefined
    ) {
      draft.push({ type: "trigger", trigger: t.ref, status: "dropped" });
      continue;
    }
    const res = executeTriggerOutcome(t, 0, draft, random, {
      checkWhen: false,
      checkNotHeld: false,
    });
    if (res === "fired") syncConditionResets(draft);
  }
}

/**
 * Runs all condition triggers (no `event`, not `every-turn`, not `forbid`) to a
 * fixed point in ref order. After each firing, resets every condition that is
 * now false and restarts from the first ref. After the turn's story, spoiling
 * triggers are logged as `held` (without drawing) to run at the next turn start.
 */
export function runConditionTriggers(
  draft: Draft,
  random: () => number,
): void {
  const afterStory = hasStoryThisTurn(draft);
  const triggers = [...draft.library.items.values()]
    .filter((i): i is TriggerItem => i.type === "trigger" && isConditionTrigger(i))
    .sort((a, b) => cmpRef(a.ref, b.ref));

  for (;;) {
    syncConditionResets(draft, triggers);
    let fired = false;
    for (const t of triggers) {
      if (
        triggerIneligibleReason(t, draft, {
          checkArmed: true,
          outcomeIndex: 0,
        }) !== undefined
      )
        continue;
      const outcome = t.outcomes[0]!;
      if (afterStory && outcomeSpoils(outcome.do, draft)) {
        draft.push({ type: "trigger", trigger: t.ref, status: "held" });
        continue;
      }
      const res = executeTriggerOutcome(t, 0, draft, random, {
        checkWhen: false,
        checkNotHeld: false,
      });
      if (res === "fired") {
        // Re-sync resets and restart from the first ref so transient false->true edges are never missed.
        fired = true;
        break;
      }
    }
    if (!fired) break;
  }
}

/** Runs `repeat: every-turn` triggers once in ref order at turn end, holding spoilers until next turn. */
export function runEveryTurnTriggers(
  draft: Draft,
  random: () => number,
): void {
  const afterStory = hasStoryThisTurn(draft);
  const triggers = [...draft.library.items.values()]
    .filter((i): i is TriggerItem => i.type === "trigger" && isEveryTurnTrigger(i))
    .sort((a, b) => cmpRef(a.ref, b.ref));

  for (const t of triggers) {
    if (triggerIneligibleReason(t, draft, { outcomeIndex: 0 }) !== undefined)
      continue;
    if (afterStory && outcomeSpoils(t.outcomes[0]!.do, draft)) {
      draft.push({ type: "trigger", trigger: t.ref, status: "held" });
      continue;
    }
    const res = executeTriggerOutcome(t, 0, draft, random, {
      checkWhen: false,
      checkNotHeld: false,
    });
    if (res === "fired") syncConditionResets(draft);
  }
}

/** Runs package `onTurnEnd` hooks in ref order, chaining condition triggers after each. */
export async function runTurnEnds(
  draft: Draft,
  env: AbilityEnv,
): Promise<void> {
  const entries = [...draft.library.turnEnds.entries()].sort(([a], [b]) =>
    cmpRef(a, b),
  );
  for (const [pkgId, fn] of entries) {
    await invokeTurnEnd(draft, pkgId, fn, env);
    runConditionTriggers(draft, env.random);
  }
}
