/**
 * Item steps, `each` follow-up, unified effect eligibility/execution, spoiler
 * checks for step completions, and double-give protection for effects and `each`.
 */
import {
  cmpRef,
  firedStoryTurn,
  type Draft,
  type GameState,
  type GiveShortfall,
} from "../state/index.js";
import {
  PLAYER,
  SESSION,
  type Give,
  type Library,
  type OtherItem,
  type Problem,
  type TriggerAction,
  type TriggerItem,
} from "../types.js";
import {
  actionsHaveEnd,
  eachTriggerRef,
  effectOf,
  effectRef,
  executeActionBatch,
  outcomeSpoils,
  sameGiveExact,
} from "./actions.js";
import { evaluateCondition } from "./eval.js";

export type EffectFailureCode =
  "unconfirmed" | "unfinished" | "used" | "condition" | "lacking" | "refused";

export type EffectFailure =
  | {
      readonly ok: false;
      readonly code: Exclude<EffectFailureCode, "lacking">;
      readonly reason: string;
      readonly publicReason?: true;
    }
  | {
      readonly ok: false;
      readonly code: "lacking";
      readonly lacking: readonly GiveShortfall[];
      readonly reason: string;
    };

export type EffectCheckResult =
  | { readonly ok: true; readonly sub: Draft; readonly ref: string }
  | (EffectFailure & { readonly problems?: readonly Problem[] });

export type EffectBasis =
  | { readonly by: "player" }
  | { readonly by: "trigger"; readonly trigger: string }
  | { readonly by: "runtime"; readonly runtime: string };

function isPublicShortfall(shortfall: GiveShortfall, pub: Library): boolean {
  const thing = pub.items.get(shortfall.thing);
  if (thing?.type !== "thing") return false;
  if (shortfall.who === PLAYER) return true;
  return pub.items.has(shortfall.who);
}

/** Secret-safe player/cross-package refusal view of an `EffectFailure`. */
export function publicEffectFailure(
  failure: EffectFailure,
  pub: Library,
): {
  readonly code: EffectFailureCode;
  readonly lacking?: readonly GiveShortfall[];
  /** Present with "refused" only for public `on: give` check refusals. */
  readonly reason?: string;
} {
  if (failure.code === "lacking") {
    // Hide the shortfall list whenever any holder or thing involved is still secret.
    if (failure.lacking.every((s) => isPublicShortfall(s, pub))) {
      return {
        code: "lacking",
        lacking: failure.lacking.map((s) => ({ ...s })),
      };
    }
    return { code: "refused" };
  }
  return {
    code: failure.code,
    ...(failure.code === "refused" && failure.publicReason
      ? { reason: failure.reason }
      : {}),
  };
}

export type EffectGiveMatch =
  | {
      readonly kind: "effect";
      readonly ref: string;
      readonly item: OtherItem;
      readonly field: string;
      readonly sentence: string;
    }
  | {
      readonly kind: "each";
      readonly ref: string;
      readonly item: OtherItem;
      readonly trigger: TriggerItem;
    };

export function stepsOfItem(itemRef: string, library: Library): TriggerItem[] {
  const out: TriggerItem[] = [];
  for (const t of library.triggers.values()) {
    if (t.step?.item === itemRef) out.push(t);
  }
  out.sort((a, b) => a.step!.index - b.step!.index);
  return out;
}

export function lastStepOfItem(
  itemRef: string,
  library: Library,
): TriggerItem | undefined {
  const steps = stepsOfItem(itemRef, library);
  return steps.at(-1);
}

export const isLastStep = (trigger: TriggerItem): boolean =>
  trigger.step !== undefined && trigger.step.index === trigger.step.count;

/**
 * When `trigger` is a step whose previous step happened in `storyTurn` (fired
 * directly or confirmed for that story turn), returns the previous step's
 * sentence so judges and host confirmation require this step to come after it.
 */
export function prevStepSentenceInTurn(
  trigger: TriggerItem,
  storyTurn: number,
  draft: Draft,
): string | undefined {
  const afterRef = trigger.step?.after;
  if (!afterRef) return undefined;
  if (firedStoryTurn(draft.triggerStatus(afterRef)) !== storyTurn)
    return undefined;
  return draft.library.triggers.get(afterRef)?.event;
}

export function eachTriggersFor(
  item: Pick<OtherItem, "ref" | "definedBy">,
  library: Library,
): TriggerItem[] {
  if (!item.definedBy) return [];
  const out: TriggerItem[] = [];
  const blocked = library.unagreedEachRuns;
  for (const t of library.triggers.values()) {
    if (t.each?.type !== item.definedBy) continue;
    if (blocked?.has(eachTriggerRef(t.ref, item.ref))) continue;
    out.push(t);
  }
  return out;
}

/** True when any item in `library` fits a type that has an `effect` field. */
export function hasEffectFields(library: Library): boolean {
  for (const item of library.items.values()) {
    if (item.type !== "other" || !item.definedBy) continue;
    const t = library.items.get(item.definedBy);
    if (
      t?.type === "type" &&
      Object.values(t.fields).some((f) => f.means === "effect")
    ) {
      return true;
    }
  }
  return false;
}

/** True when a confirmed effect can still execute in the future. */
export function canEffectStillRun(
  item: OtherItem,
  field: string,
  state: GameState,
): boolean {
  const effect = effectOf(item, field);
  if (!effect) return false;
  if (
    effect.repeat === "once" &&
    state.triggers.get(effectRef(item.ref, field))?.firedEver
  ) {
    return false;
  }
  if (state.ending !== undefined && actionsHaveEnd(effect.do)) return false;
  return true;
}

/**
 * Single authority for whether an item's effect can run right now, used by
 * both `each` triggers and UI panels/buttons. Checks in contract order:
 * unconfirmed -> unfinished -> used -> ending -> condition -> dry-run batch.
 */
export function checkEffect(
  item: OtherItem,
  field: string,
  draft: Draft,
): EffectCheckResult {
  const effect = effectOf(item, field);
  if (!effect) {
    return {
      ok: false,
      code: "unconfirmed",
      reason: "this effect has not been confirmed yet",
    };
  }
  const steps = stepsOfItem(item.ref, draft.library);
  if (steps.some((s) => !draft.triggerStatus(s.ref).firedEver)) {
    return {
      ok: false,
      code: "unfinished",
      reason: "not all steps of this item have happened yet",
    };
  }
  const ref = effectRef(item.ref, field);
  if (effect.repeat === "once" && draft.triggerStatus(ref).firedEver) {
    return {
      ok: false,
      code: "used",
      reason: "already took effect once",
    };
  }
  if (draft.state.ending !== undefined && actionsHaveEnd(effect.do)) {
    return {
      ok: false,
      code: "refused",
      reason: "the game already has an ending",
    };
  }
  if (
    effect.when &&
    evaluateCondition(effect.when, draft, item.package) !== true
  ) {
    return {
      ok: false,
      code: "condition",
      reason: "its precondition does not hold right now",
    };
  }

  const sub = draft.fork();
  // Runtime-created dynamic effects execute under their creator runtime's
  // permissions (never `session` or extension trigger privileges) while keeping
  // `effectRef(item.ref, field)` as the effect's bookkeeping ref.
  const creator =
    item.package === SESSION ? draft.state.createdBy.get(item.ref) : undefined;
  const actor =
    creator?.kind === "runtime" ? creator : ({ kind: "trigger", ref } as const);
  const res = executeActionBatch(sub, effect.do, {
    actor,
    why: item.secret ? "" : item.name || item.id,
  });
  if (!res.ok) {
    return res.kind === "lacking"
      ? {
          ok: false,
          code: "lacking",
          lacking: res.lacking,
          reason: res.reason,
          problems: sub.problems,
        }
      : {
          ok: false,
          code: "refused",
          reason: res.reason,
          ...(res.publicReason ? { publicReason: true } : {}),
          problems: sub.problems,
        };
  }
  return { ok: true, sub, ref };
}

/**
 * Executes an item's effect via `checkEffect`. Trigger-initiated failures are
 * logged as `refused` (except already-used `once` or post-ending `end` effects,
 * which are skipped quietly); player-initiated failures write nothing.
 */
export function runEffect(
  item: OtherItem,
  field: string,
  draft: Draft,
  opts: {
    readonly basis: EffectBasis;
    readonly onSuccess?: () => void;
  },
): { readonly ok: true; readonly ref: string } | EffectFailure {
  const checked = checkEffect(item, field, draft);
  if (checked.ok) {
    draft.push({
      type: "trigger",
      trigger: checked.ref,
      status: "fired",
      basis: opts.basis,
    });
    draft.absorb(checked.sub);
    opts.onSuccess?.();
    return { ok: true, ref: checked.ref };
  }

  if (opts.basis.by === "trigger") {
    const effect = effectOf(item, field);
    const ended =
      checked.code === "refused" &&
      draft.state.ending !== undefined &&
      effect !== undefined &&
      actionsHaveEnd(effect.do);
    if (checked.code !== "used" && !ended) {
      if (checked.problems?.length) draft.problems.push(...checked.problems);
      draft.push({
        type: "trigger",
        trigger: effectRef(item.ref, field),
        status: "refused",
        basis: opts.basis,
        reason: checked.reason,
      });
    }
  } else if (checked.problems?.length) {
    draft.problems.push(...checked.problems);
  }
  return checked.code === "lacking"
    ? {
        ok: false,
        code: "lacking",
        lacking: checked.lacking,
        reason: checked.reason,
      }
    : {
        ok: false,
        code: checked.code,
        reason: checked.reason,
        ...(checked.publicReason ? { publicReason: true } : {}),
      };
}

/**
 * True when firing this step after the turn's story would expose a secret item,
 * an ending, a reveal, or a secret thing given to the player via its follow-up.
 */
export function stepSpoils(trigger: TriggerItem, draft: Draft): boolean {
  if (!isLastStep(trigger)) return false;
  const item = draft.library.items.get(trigger.step!.item);
  if (item?.type !== "other" || !item.definedBy) return false;
  if (item.secret && !draft.state.revealed.includes(item.ref)) return true;

  for (const eachTrigger of eachTriggersFor(item, draft.library)) {
    const actions = eachTrigger.outcomes[0]?.do ?? [];
    const ownActions = actions.filter((a) => a.kind !== "apply");
    // Once an ending exists, an `each` group with `end` is refused before any of its `apply` actions run.
    if (draft.state.ending !== undefined && actionsHaveEnd(ownActions))
      continue;
    if (outcomeSpoils(ownActions, draft)) return true;
    for (const action of actions) {
      if (action.kind !== "apply") continue;
      if (!canEffectStillRun(item, action.effect, draft.state)) continue;
      const eff = effectOf(item, action.effect);
      if (eff && outcomeSpoils(eff.do, draft)) return true;
    }
  }
  return false;
}

/**
 * Runs post-completion follow-up for a last step: reveals a secret item, then
 * executes each matching `each` trigger in ref order (its plugin actions as one
 * batch, followed by each `apply` as its own batch in the item's package scope).
 */
export function runAfterLastStep(
  trigger: TriggerItem,
  draft: Draft,
  onGroupSuccess: () => void,
): void {
  if (!isLastStep(trigger)) return;
  const item = draft.library.items.get(trigger.step!.item);
  if (item?.type !== "other" || !item.definedBy) return;

  if (item.secret && !draft.state.revealed.includes(item.ref)) {
    draft.push({
      type: "reveal",
      by: { kind: "trigger", ref: trigger.ref },
      item: item.ref,
    });
  }

  const current = draft.library.items.get(item.ref);
  if (current?.type !== "other" || !current.definedBy) return;

  // When confirming a step from an earlier turn's story, only plugins active
  // in that earlier turn may run their `each` follow-up.
  const storyTurn = firedStoryTurn(draft.triggerStatus(trigger.ref));
  const earlierPkgs =
    storyTurn !== undefined && storyTurn < draft.turn
      ? draft.state.storyPackages.get(storyTurn)
      : undefined;
  const allowedEachPkgs = earlierPkgs
    ? new Set(earlierPkgs.use.map((p) => p.id))
    : undefined;

  const applied = new Set<string>();
  for (const eachTrigger of eachTriggersFor(current, draft.library)) {
    if (allowedEachPkgs && !allowedEachPkgs.has(eachTrigger.package)) continue;
    const eachRef = eachTriggerRef(eachTrigger.ref, current.ref);
    const actions = eachTrigger.outcomes[0]?.do ?? [];
    const ownActions = actions.filter((a) => a.kind !== "apply");
    const applyActions = actions.filter(
      (a): a is Extract<TriggerAction, { kind: "apply" }> => a.kind === "apply",
    );

    const sub = draft.fork();
    const res = executeActionBatch(sub, ownActions, {
      actor: { kind: "trigger", ref: eachRef },
      why: eachTrigger.secret ? "" : eachTrigger.name,
      itemName: current.name,
    });
    if (!res.ok) {
      draft.problems.push(...sub.problems);
      draft.push({
        type: "trigger",
        trigger: eachRef,
        status: "refused",
        reason: res.reason,
      });
      draft.problems.push({
        level: "notice",
        package: eachTrigger.package,
        item: eachTrigger.ref,
        message: `Trigger "${eachRef}" refused: ${res.reason}`,
      });
      continue;
    }

    draft.push({ type: "trigger", trigger: eachRef, status: "fired" });
    draft.absorb(sub);
    if (ownActions.length > 0) onGroupSuccess();

    for (const applyAction of applyActions) {
      const rawSentence = Object.hasOwn(current.data, applyAction.effect)
        ? current.data[applyAction.effect]
        : undefined;
      // Optional effect field left empty: do nothing.
      if (typeof rawSentence !== "string" || !rawSentence.trim()) continue;
      const effRef = effectRef(current.ref, applyAction.effect);
      if (applied.has(effRef)) continue;
      applied.add(effRef);
      runEffect(current, applyAction.effect, draft, {
        basis: { by: "trigger", trigger: eachRef },
        onSuccess: onGroupSuccess,
      });
    }
  }
}

/**
 * Finds confirmed effects and `each` triggers whose own `give` matches any
 * transfer in `gives` on thing, canonical from, canonical to, AND exact count,
 * provided the group can still execute in the future or already fired on/after
 * `storyTurn` (defaults to `draft.turn`). Shared by host `give`, current-turn
 * keeper, and catch-up keeper.
 */
export function findMatchingEffectGives(
  gives: readonly Give[],
  draft: Draft,
  opts?: { readonly storyTurn?: number },
): EffectGiveMatch[] {
  const effective = gives.filter((g) => g.from !== g.to);
  if (effective.length === 0) return [];
  const sinceTurn = opts?.storyTurn ?? draft.turn;

  const matches: EffectGiveMatch[] = [];

  for (const item of draft.library.items.values()) {
    if (item.type !== "other" || !item.definedBy) continue;

    if (item.effects) {
      for (const [field, effect] of Object.entries(item.effects)) {
        const ref = effectRef(item.ref, field);
        const status = draft.triggerStatus(ref);
        const firedSince =
          status.handled?.status === "fired" &&
          status.handled.turn >= sinceTurn;
        if (!canEffectStillRun(item, field, draft.state) && !firedSince)
          continue;
        const hits = effect.do.some(
          (a) =>
            a.kind === "give" &&
            effective.some((g) => sameGiveExact(a, g, draft.state)),
        );
        if (!hits) continue;
        const raw = Object.hasOwn(item.data, field)
          ? item.data[field]
          : undefined;
        matches.push({
          kind: "effect",
          ref,
          item,
          field,
          sentence: typeof raw === "string" ? raw.trim() : "",
        });
      }
    }

    let lastStep: TriggerItem | undefined;
    let lookedUpLastStep = false;
    for (const eachTrigger of eachTriggersFor(item, draft.library)) {
      const ownActions = (eachTrigger.outcomes[0]?.do ?? []).filter(
        (a) => a.kind !== "apply",
      );
      const hits = ownActions.some(
        (a) =>
          a.kind === "give" &&
          effective.some((g) => sameGiveExact(a, g, draft.state)),
      );
      if (!hits) continue;
      const ref = eachTriggerRef(eachTrigger.ref, item.ref);
      const status = draft.triggerStatus(ref);
      // Include `refused` so a failed exchange of this turn still blocks a standalone half-transfer.
      const handledSince =
        (status.handled?.status === "fired" ||
          status.handled?.status === "refused") &&
        status.handled.turn >= sinceTurn;
      if (!handledSince) {
        if (draft.state.ending !== undefined && actionsHaveEnd(ownActions))
          continue;
        if (!lookedUpLastStep) {
          lastStep = lastStepOfItem(item.ref, draft.library);
          lookedUpLastStep = true;
        }
        if (!lastStep || draft.triggerStatus(lastStep.ref).firedEver) continue;
      }
      matches.push({ kind: "each", ref, item, trigger: eachTrigger });
    }
  }

  matches.sort((a, b) => cmpRef(a.ref, b.ref));
  return matches;
}
