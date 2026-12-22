/**
 * Executes sentence triggers, code triggers (with edge detection, reset, once,
 * fixed-point chaining and at-most-once-per-turn guard), and package onTurnEnd
 * hooks during settle.
 */
import {
  invokeAbility,
  invokeTurnEnd,
  type AbilityEnv,
} from "../agents/ability.js";
import { resolveAbility, type Draft } from "../state/index.js";
import type { Actor, Problem, TriggerAction, TriggerItem } from "../types.js";
import { evaluateCondition } from "./eval.js";

export interface RunTriggersOptions {
  readonly turn: number;
  readonly env: AbilityEnv;
  /** Secret sentence trigger refs reported by the host this turn. */
  readonly hostHappened: ReadonlySet<string>;
  /** Non-secret sentence trigger refs reported by the keeper this turn. */
  readonly keeperHappened: ReadonlySet<string>;
  /** False when the keeper failed, so non-secret sentence triggers were not judged. */
  readonly keeperJudged: boolean;
}

function canFire(trigger: TriggerItem, draft: Draft, turn: number): boolean {
  const status = draft.triggerStatus(trigger.ref);
  if (trigger.once && status.firedEver) return false;
  if (!status.armed) return false;
  if (status.lastFiredTurn === turn) return false;
  return true;
}

async function runTriggerActions(
  trigger: TriggerItem,
  draft: Draft,
  env: AbilityEnv,
  problems: Problem[],
): Promise<void> {
  const actor: Actor = { kind: "trigger", ref: trigger.ref };
  for (const action of trigger.do) {
    await runOneAction(trigger, actor, action, draft, env, problems);
  }
}

async function runOneAction(
  trigger: TriggerItem,
  actor: Actor,
  action: TriggerAction,
  draft: Draft,
  env: AbilityEnv,
  problems: Problem[],
): Promise<void> {
  switch (action.kind) {
    case "set": {
      const res = draft.change(actor, {
        state: action.state,
        set: action.value,
        why: `trigger ${trigger.ref}`,
      });
      if (!res.ok && !res.problem) {
        problems.push({
          level: "error",
          code: "trigger-action-failed",
          package: trigger.package,
          item: trigger.ref,
          message: `Trigger "${trigger.ref}" failed to set "${action.state}": ${res.reason}`,
        });
      }
      return;
    }
    case "add": {
      const res = draft.change(actor, {
        state: action.state,
        add: action.value,
        why: `trigger ${trigger.ref}`,
      });
      if (!res.ok && !res.problem) {
        problems.push({
          level: "error",
          code: "trigger-action-failed",
          package: trigger.package,
          item: trigger.ref,
          message: `Trigger "${trigger.ref}" failed to add to "${action.state}": ${res.reason}`,
        });
      }
      return;
    }
    case "tell": {
      draft.tell(trigger.ref, action.text);
      return;
    }
    case "call": {
      const ability = resolveAbility(
        draft.library,
        action.ability,
        trigger.package,
      );
      if (!ability) {
        problems.push({
          level: "error",
          code: "trigger-action-failed",
          package: trigger.package,
          item: trigger.ref,
          message: `Trigger "${trigger.ref}" could not find ability "${action.ability}"`,
        });
        return;
      }
      const res = await invokeAbility(ability, actor, action.input, draft, env);
      if (!res.ok) {
        problems.push(
          res.problem ?? {
            level: "error",
            code: "trigger-action-failed",
            package: trigger.package,
            item: trigger.ref,
            message: `Trigger "${trigger.ref}" failed to call "${ability.ref}": ${res.message}`,
          },
        );
      }
      return;
    }
  }
}

export async function runTriggers(
  draft: Draft,
  options: RunTriggersOptions,
): Promise<readonly Problem[]> {
  const { turn, env, hostHappened, keeperHappened, keeperJudged } = options;
  const problems: Problem[] = [];

  const triggers = draft
    .allItems()
    .filter((item): item is TriggerItem => item.type === "trigger");

  const sentenceTriggers: TriggerItem[] = [];
  const codeTriggers: TriggerItem[] = [];
  for (const trigger of triggers) {
    if (typeof trigger.when === "string") sentenceTriggers.push(trigger);
    else codeTriggers.push(trigger);
  }

  // 1. Sentence triggers (reported by host for secret ones, keeper for non-secret ones).
  for (const trigger of sentenceTriggers) {
    const judged = trigger.secret ? true : keeperJudged;
    if (!judged) continue;
    const reported = trigger.secret
      ? hostHappened.has(trigger.ref)
      : keeperHappened.has(trigger.ref);
    const status = draft.triggerStatus(trigger.ref);

    if (reported) {
      if (canFire(trigger, draft, turn)) {
        draft.recordTrigger(trigger.ref, "fired", turn);
        await runTriggerActions(trigger, draft, env, problems);
      }
    } else if (!status.armed && !trigger.once) {
      draft.recordTrigger(trigger.ref, "reset", turn);
    }
  }

  // 2. Reset any previously fired code triggers whose condition is already false
  // before the firing loop, so a chain in this turn can fire them on a new edge.
  for (const trigger of codeTriggers) {
    const status = draft.triggerStatus(trigger.ref);
    if (status.armed || trigger.once) continue;
    if (typeof trigger.when !== "string") {
      if (!evaluateCondition(trigger.when, draft, turn, trigger.package)) {
        draft.recordTrigger(trigger.ref, "reset", turn);
      }
    }
  }

  // 3. Fire code triggers repeatedly until nothing new fires; each fires at most once a turn.
  let firedAny = true;
  while (firedAny) {
    firedAny = false;
    for (const trigger of codeTriggers) {
      if (typeof trigger.when === "string") continue;
      if (!canFire(trigger, draft, turn)) continue;
      if (!evaluateCondition(trigger.when, draft, turn, trigger.package))
        continue;

      draft.recordTrigger(trigger.ref, "fired", turn);
      firedAny = true;
      await runTriggerActions(trigger, draft, env, problems);
    }
  }

  // 4. Reset code triggers whose condition ended up false after actions settled
  // (e.g. a trigger whose own action cleared its condition, or part of a cycle).
  for (const trigger of codeTriggers) {
    const status = draft.triggerStatus(trigger.ref);
    if (status.armed || trigger.once) continue;
    if (typeof trigger.when !== "string") {
      if (!evaluateCondition(trigger.when, draft, turn, trigger.package)) {
        draft.recordTrigger(trigger.ref, "reset", turn);
      }
    }
  }

  return problems;
}

export async function runTurnEnds(
  draft: Draft,
  env: AbilityEnv,
): Promise<readonly Problem[]> {
  const problems: Problem[] = [];
  for (const [pkgId, fn] of draft.library.turnEnds) {
    const hookProblems = await invokeTurnEnd(pkgId, fn, draft, env);
    problems.push(...hookProblems);
  }
  return problems;
}
