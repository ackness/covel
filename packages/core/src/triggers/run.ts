/**
 * Synchronous trigger execution: single eligibility authority, atomic forked
 * outcomes, chance draws, condition chaining with immediate reset sync,
 * post-story spoiler deferral via `held`, every-turn triggers, and handover
 * protection.
 */
import {
  cmpRef,
  placeOf,
  type Draft,
  type HeldTrigger,
} from "../state/index.js";
import {
  NONE,
  PLAYER,
  type Condition,
  type EventBasis,
  type Give,
  type Outcome,
  type TriggerItem,
} from "../types.js";
import {
  actionsHaveEnd,
  executeActionBatch,
  outcomeSpoils,
  sameGiveRoute,
  triggerOwnerMeta,
} from "./actions.js";
import { isLastStep, runAfterLastStep, stepSpoils } from "./effects.js";
import { evaluateCondition } from "./eval.js";

export type TriggerExecutionResult = "fired" | "missed" | "refused" | "skipped";

export interface CheckTriggerOptions {
  /** Check `when` condition (default true; false when running a `held` trigger). */
  readonly checkWhen?: boolean;
  /** Require `status.held === undefined` (default true; false when running a `held` trigger). */
  readonly checkNotHeld?: boolean;
  /** Let the host report an event after it said a transfer was apart from it. */
  readonly allowDropped?: boolean;
  /** Require `status.armed` (condition triggers only). */
  readonly checkArmed?: boolean;
  /** Specific outcome index to check; when omitted, checks whether any outcome can run. */
  readonly outcomeIndex?: number;
}

export type GiveEventMatchKind =
  "eligible" | "notYet" | "held" | "fired" | "missed" | "refused";

export interface GiveEventMatch {
  readonly trigger: TriggerItem;
  readonly kind: GiveEventMatchKind;
}

/** True when `trigger` fired after the previous turn's story (so this turn only narrates it). */
export function isPrevTurnLateFired(
  trigger: TriggerItem,
  draft: Draft,
): boolean {
  const h = draft.triggerStatusFor(trigger).handled;
  return (
    h !== undefined &&
    h.turn === draft.turn - 1 &&
    h.status === "fired" &&
    h.late === true
  );
}

export const outcomeHasEnd = (outcome: Outcome): boolean =>
  actionsHaveEnd(outcome.do);

export const hasStoryThisTurn = (draft: Draft): boolean =>
  draft.state.stories.some((s) => s.turn === draft.turn);

export const isEachTrigger = (t: TriggerItem): boolean => t.each !== undefined;

export const isConditionTrigger = (t: TriggerItem): boolean =>
  t.when !== undefined &&
  t.event === undefined &&
  t.each === undefined &&
  t.repeat !== "every-turn" &&
  t.forbid === undefined;

export const isEveryTurnTrigger = (t: TriggerItem): boolean =>
  t.repeat === "every-turn" && t.forbid === undefined && t.each === undefined;

export const isEventTrigger = (t: TriggerItem): boolean =>
  t.event !== undefined && t.each === undefined;

export const isForbidTrigger = (t: TriggerItem): boolean =>
  t.forbid !== undefined;

/**
 * Says why `when` does not hold. Names the place when only a place is wrong:
 * a story often gets there first, and the host can still record the move.
 */
function unmetReason(when: Condition, draft: Draft, pkg: string): string {
  const reason = "its precondition does not hold right now";
  const unmet = ("all" in when ? when.all : [when]).filter(
    (c) => evaluateCondition(c, draft, pkg) !== true,
  );
  const places = unmet.flatMap((c) => ("at" in c ? [c.at] : []));
  if (places.length < unmet.length) return reason;
  const label = (ref: string | undefined): string => {
    const item = ref === undefined ? undefined : draft.library.items.get(ref);
    return item ? `${item.name} (${item.ref})` : (ref ?? "an unknown place");
  };
  const wrong = places.map(
    ({ who, place }) =>
      `${label(who)} is at ${label(placeOf(who, draft.library, draft.state))}, not at ${label(place)}`,
  );
  return `${reason}: ${wrong.join("; ")}. If that changed this turn, record it with move, then settle this event again`;
}

/**
 * Single authority for whether a trigger (or one of its outcomes) can execute
 * right now. Returns a reason when it cannot, or undefined when eligible.
 */
export function triggerIneligibleReason(
  trigger: TriggerItem,
  draft: Draft,
  opts: CheckTriggerOptions = {},
): string | undefined {
  const status = draft.triggerStatusFor(trigger);
  if (opts.checkNotHeld !== false && status.held !== undefined) {
    return 'this event is held from an earlier turn; settle it under "held"';
  }
  if (
    status.handled?.turn === draft.turn &&
    !(opts.allowDropped && status.handled.status === "dropped")
  ) {
    return "already handled this turn";
  }
  if (opts.checkArmed && !status.armed) {
    return "waiting for its condition to become false before firing again";
  }
  if (trigger.repeat === "once" && status.firedEver) {
    return "already took effect once";
  }
  if (opts.checkWhen !== false) {
    if (
      trigger.step?.after !== undefined &&
      !draft.triggerStatus(trigger.step.after).firedEver
    ) {
      return "the previous step has not happened yet";
    }
    const pkg = trigger.whenPackage ?? trigger.package;
    if (trigger.when && evaluateCondition(trigger.when, draft, pkg) !== true) {
      return unmetReason(trigger.when, draft, pkg);
    }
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

/** True when firing `trigger`'s outcome (or a last step's follow-up) after the story would spoil it. */
export function triggerSpoils(
  trigger: TriggerItem,
  outcomeIndex: number,
  draft: Draft,
): boolean {
  if (trigger.step !== undefined) return stepSpoils(trigger, draft);
  const outcome = trigger.outcomes[outcomeIndex];
  return outcome ? outcomeSpoils(outcome.do, draft) : false;
}

/** True when an event trigger can currently take place on `draft`. */
export const isEventTriggerEligible = (t: TriggerItem, draft: Draft): boolean =>
  isEventTrigger(t) && triggerIneligibleReason(t, draft) === undefined;

export function eligibleEventTriggers(draft: Draft): TriggerItem[] {
  return [...draft.library.triggers.values()].filter((t) =>
    isEventTriggerEligible(t, draft),
  );
}

export interface EventInReach {
  readonly trigger: TriggerItem;
  /** Set when it only waits for the player to be in one of these places. */
  readonly places?: readonly string[];
}

/**
 * What the turn may bring about: events that can happen here and now, then those
 * that wait for the player to be in a certain place. A turn often takes them there.
 */
export function eventsInReach(draft: Draft): EventInReach[] {
  const here = eligibleEventTriggers(draft);
  const visit = (place: string): Draft => {
    const there = draft.fork();
    there.commitMove({ kind: "host" }, { who: PLAYER, to: place });
    return there;
  };
  const holds = (t: TriggerItem, there: Draft): boolean =>
    evaluateCondition(t.when!, there, t.whenPackage ?? t.package) === true;
  const away = visit(NONE);
  const waiting = [...draft.library.triggers.values()].filter(
    (t) =>
      isEventTrigger(t) &&
      t.when &&
      !here.includes(t) &&
      triggerIneligibleReason(t, draft, { checkWhen: false }) === undefined &&
      // Being away from here is enough for it: there is no place to name.
      !holds(t, away),
  );
  const visits = [...draft.library.items.values()]
    .filter((i) => i.type === "place")
    .map((p) => ({ place: p.ref, there: visit(p.ref) }));
  return [
    ...here.map((trigger) => ({ trigger })),
    ...waiting.flatMap((trigger) => {
      const places = visits
        .filter((v) => holds(trigger, v.there))
        .map((v) => v.place);
      return places.length > 0 ? [{ trigger, places }] : [];
    }),
  ];
}

export function heldEventTriggers(
  draft: Draft,
): { readonly trigger: TriggerItem; readonly held: HeldTrigger }[] {
  const out: { readonly trigger: TriggerItem; readonly held: HeldTrigger }[] =
    [];
  for (const trigger of draft.library.triggers.values()) {
    if (!isEventTrigger(trigger)) continue;
    const held = draft.triggerStatusFor(trigger).held;
    if (held) out.push({ trigger, held });
  }
  return out;
}

export function activeForbidTriggers(draft: Draft): TriggerItem[] {
  return [...draft.library.triggers.values()].filter(
    (t) =>
      isForbidTrigger(t) &&
      t.when !== undefined &&
      evaluateCondition(t.when, draft, t.whenPackage ?? t.package) === true,
  );
}

/** Outcomes of a trigger that can still execute given the current ending/once state. */
function activeOutcomesForGiveCheck(
  item: TriggerItem,
  kind: GiveEventMatchKind,
  draft: Draft,
): readonly Outcome[] {
  const status = draft.triggerStatusFor(item);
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
        effective.some((g) => sameGiveRoute(action, g, draft.state)),
    ),
  );
}

/**
 * Finds event triggers whose executable outcomes contain a `give` with the same
 * thing, from and to as any transfer in `gives`, among triggers that are
 * currently eligible, still held, or already handled this turn (fired, missed,
 * refused). One `dropped` this turn still counts as eligible: a transfer that was
 * apart from it says nothing about the next one. `assumeWhenTrue` names events
 * that could happen when the story was told, whatever became of their `when`
 * since. With `notYet`, events only kept back by their `when` match too: the turn
 * may still make it true.
 */
export function findMatchingGiveEvents(
  gives: readonly Give[],
  draft: Draft,
  opts?: {
    readonly assumeWhenTrue?: ReadonlySet<string>;
    readonly notYet?: boolean;
  },
): GiveEventMatch[] {
  const effective = gives.filter((g) => g.from !== g.to);
  if (effective.length === 0) return [];

  const matches: GiveEventMatch[] = [];
  for (const item of draft.library.triggers.values()) {
    if (!isEventTrigger(item)) continue;
    const status = draft.triggerStatusFor(item);
    const thisTurn =
      status.handled?.turn === draft.turn ? status.handled.status : undefined;

    const matchesKind = (kind: GiveEventMatchKind): boolean =>
      outcomesMatchGives(
        activeOutcomesForGiveCheck(item, kind, draft),
        effective,
        draft,
      );

    if (status.held !== undefined) {
      if (matchesKind("held")) matches.push({ trigger: item, kind: "held" });
      continue;
    }
    if (
      thisTurn === "fired" ||
      thisTurn === "missed" ||
      thisTurn === "refused"
    ) {
      if (matchesKind(thisTurn))
        matches.push({ trigger: item, kind: thisTurn });
      continue;
    }
    if (!matchesKind("eligible")) continue;
    const assumed = opts?.assumeWhenTrue?.has(item.ref) === true;
    if (
      triggerIneligibleReason(item, draft, {
        allowDropped: true,
        checkWhen: !assumed,
      }) === undefined
    )
      matches.push({ trigger: item, kind: "eligible" });
    else if (
      opts?.notYet &&
      triggerIneligibleReason(item, draft, {
        allowDropped: true,
        checkWhen: false,
      }) === undefined
    )
      matches.push({ trigger: item, kind: "notYet" });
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
  for (const item of draft.library.triggers.values()) {
    if (!isEventTrigger(item)) continue;
    if (outcomesMatchGives(item.outcomes, effective, draft)) matches.push(item);
  }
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
    readonly allowDropped?: boolean;
  } = {},
): TriggerExecutionResult {
  if (
    triggerIneligibleReason(trigger, draft, {
      outcomeIndex,
      checkWhen: opts.checkWhen,
      checkNotHeld: opts.checkNotHeld,
      allowDropped: opts.allowDropped,
    }) !== undefined
  )
    return "skipped";

  const outcome = trigger.outcomes[outcomeIndex]!;
  const multi = trigger.outcomes.length > 1;
  const meta = {
    ...triggerOwnerMeta(trigger),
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
  const batch = executeActionBatch(sub, outcome.do, {
    actor: { kind: "trigger", ref: trigger.ref },
    why: trigger.secret ? "" : trigger.name,
  });

  if (!batch.ok) {
    // Keep child diagnostics (e.g. a throwing check) while rolling back effects.
    draft.problems.push(...sub.problems);
    draft.push({
      type: "trigger",
      trigger: trigger.ref,
      status: "refused",
      ...meta,
      reason: batch.reason,
    });
    if (!isEventTrigger(trigger)) {
      draft.problems.push({
        level: "notice",
        package: trigger.package,
        item: trigger.ref,
        message: `Trigger "${trigger.ref}" refused: ${batch.reason}`,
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
  if (isLastStep(trigger)) {
    runAfterLastStep(trigger, draft, () => runConditionTriggers(draft, random));
  }
  return "fired";
}

/** Logs `reset` for every disarmed, repeatable condition trigger whose `when` is now false. */
function syncConditionResets(
  draft: Draft,
  triggers?: readonly TriggerItem[],
): void {
  const list =
    triggers ?? [...draft.library.triggers.values()].filter(isConditionTrigger);
  for (const t of list) {
    const status = draft.triggerStatusFor(t);
    if (status.armed || (t.repeat === "once" && status.firedEver)) continue;
    if (
      evaluateCondition(t.when!, draft, t.whenPackage ?? t.package) === false
    ) {
      draft.push({
        type: "trigger",
        trigger: t.ref,
        ...triggerOwnerMeta(t),
        status: "reset",
      });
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
  const held = [...draft.library.triggers.values()].filter(
    (t) =>
      !isEventTrigger(t) &&
      !isEachTrigger(t) &&
      draft.triggerStatusFor(t).held !== undefined,
  );

  for (const t of held) {
    if (
      triggerIneligibleReason(t, draft, {
        checkWhen: false,
        checkNotHeld: false,
        outcomeIndex: 0,
      }) !== undefined
    ) {
      draft.push({
        type: "trigger",
        trigger: t.ref,
        ...triggerOwnerMeta(t),
        status: "dropped",
      });
      continue;
    }
    const res = executeTriggerOutcome(t, 0, draft, random, {
      checkWhen: false,
      checkNotHeld: false,
    });
    if (res === "fired" || res === "missed") syncConditionResets(draft);
  }
}

/**
 * Runs all condition triggers (no `event`, not `every-turn`, not `forbid`) to a
 * fixed point in ref order. After each firing, resets every condition that is
 * now false and restarts from the first ref. After the turn's story, spoiling
 * triggers are logged as `held` (without drawing) to run at the next turn start.
 */
export function runConditionTriggers(draft: Draft, random: () => number): void {
  const afterStory = hasStoryThisTurn(draft);
  const triggers = [...draft.library.triggers.values()].filter(
    isConditionTrigger,
  );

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
        draft.push({
          type: "trigger",
          trigger: t.ref,
          ...triggerOwnerMeta(t),
          status: "held",
        });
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
export function runEveryTurnTriggers(draft: Draft, random: () => number): void {
  const afterStory = hasStoryThisTurn(draft);
  const triggers = [...draft.library.triggers.values()].filter(
    isEveryTurnTrigger,
  );

  for (const t of triggers) {
    if (triggerIneligibleReason(t, draft, { outcomeIndex: 0 }) !== undefined)
      continue;
    if (afterStory && outcomeSpoils(t.outcomes[0]!.do, draft)) {
      draft.push({
        type: "trigger",
        trigger: t.ref,
        ...triggerOwnerMeta(t),
        status: "held",
      });
      continue;
    }
    const res = executeTriggerOutcome(t, 0, draft, random, {
      checkWhen: false,
      checkNotHeld: false,
    });
    if (res === "fired") syncConditionResets(draft);
  }
}
