/**
 * Executes sentence triggers, code triggers (ordered by ref, three-valued
 * conditions, edge detection, reset, once, fixed-point chaining and
 * at-most-once-per-turn guard), and package onTurnEnd hooks.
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
  /** Non-secret sentence trigger refs reported by the keeper in this settle. */
  readonly keeperHappened: ReadonlySet<string>;
  /** False when the keeper did not judge this turn's story (failed). */
  readonly keeperJudged: boolean;
}

export function canTriggerFire(
  trigger: TriggerItem,
  draft: Draft,
  turn: number,
): boolean {
  const status = draft.triggerStatus(trigger.ref);
  if (trigger.once && status.firedEver) return false;
  if (!status.armed) return false;
  if (status.lastFiredTurn === turn) return false;
  return true;
}

/**
 * Logs `fired` before starting actions, runs actions in declaration order, and
 * skips the remaining actions of this trigger if any action fails.
 */
export async function fireTrigger(
  trigger: TriggerItem,
  draft: Draft,
  turn: number,
  env: AbilityEnv,
  problems: Problem[],
): Promise<void> {
  draft.recordTrigger(trigger.ref, "fired", turn);
  const actor: Actor = { kind: "trigger", ref: trigger.ref };
  for (const action of trigger.do) {
    const ok = await runOneAction(trigger, actor, action, draft, env, problems);
    if (!ok) break;
  }
}

async function runOneAction(
  trigger: TriggerItem,
  actor: Actor,
  action: TriggerAction,
  draft: Draft,
  env: AbilityEnv,
  problems: Problem[],
): Promise<boolean> {
  switch (action.kind) {
    case "set": {
      const res = draft.change(actor, {
        state: action.state,
        set: action.value,
        why: `trigger ${trigger.ref}`,
      });
      if (!res.ok) {
        if (!res.problem) {
          problems.push({
            level: "error",
            code: "trigger-action-failed",
            package: trigger.package,
            item: trigger.ref,
            message: `Trigger "${trigger.ref}" failed to set "${action.state}": ${res.reason}`,
          });
        }
        return false;
      }
      return true;
    }
    case "add": {
      const res = draft.change(actor, {
        state: action.state,
        add: action.value,
        why: `trigger ${trigger.ref}`,
      });
      if (!res.ok) {
        if (!res.problem) {
          problems.push({
            level: "error",
            code: "trigger-action-failed",
            package: trigger.package,
            item: trigger.ref,
            message: `Trigger "${trigger.ref}" failed to add to "${action.state}": ${res.reason}`,
          });
        }
        return false;
      }
      return true;
    }
    case "tell": {
      draft.tell(trigger.ref, action.text);
      return true;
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
        return false;
      }
      const res = await invokeAbility(ability, actor, action.input, draft, env, {
        spendBudget: true,
      });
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
        return false;
      }
      return true;
    }
  }
}

export async function runTriggers(
  draft: Draft,
  options: RunTriggersOptions,
): Promise<readonly Problem[]> {
  const { turn, env, keeperHappened, keeperJudged } = options;
  const problems: Problem[] = [];

  // Run triggers in deterministic order of their full refs.
  const triggers = draft
    .allItems()
    .filter((item): item is TriggerItem => item.type === "trigger")
    .sort((a, b) => a.ref.localeCompare(b.ref));

  const publicSentence: TriggerItem[] = [];
  const codeTriggers: TriggerItem[] = [];
  for (const trigger of triggers) {
    if (typeof trigger.when === "string") {
      if (!trigger.secret) publicSentence.push(trigger);
    } else {
      codeTriggers.push(trigger);
    }
  }

  // 1. Public sentence triggers judged by the keeper (secret ones already ran during host happened).
  if (keeperJudged) {
    for (const trigger of publicSentence) {
      const status = draft.triggerStatus(trigger.ref);
      if (keeperHappened.has(trigger.ref)) {
        if (canTriggerFire(trigger, draft, turn)) {
          await fireTrigger(trigger, draft, turn, env, problems);
        }
      } else if (!status.armed && !trigger.once) {
        draft.recordTrigger(trigger.ref, "reset", turn);
      }
    }
  }

  // 2. Reset any previously fired code triggers whose condition is already false.
  for (const trigger of codeTriggers) {
    const status = draft.triggerStatus(trigger.ref);
    if (status.armed || trigger.once || typeof trigger.when === "string")
      continue;
    if (evaluateCondition(trigger.when, draft, turn, trigger.package) === "false") {
      draft.recordTrigger(trigger.ref, "reset", turn);
    }
  }

  // 3. Fire code triggers repeatedly until nothing new fires; each fires at most once a turn.
  let firedAny = true;
  while (firedAny) {
    firedAny = false;
    for (const trigger of codeTriggers) {
      if (typeof trigger.when === "string") continue;
      if (!canTriggerFire(trigger, draft, turn)) continue;
      if (
        evaluateCondition(trigger.when, draft, turn, trigger.package) !== "true"
      )
        continue;
      firedAny = true;
      await fireTrigger(trigger, draft, turn, env, problems);
    }
  }

  // 4. Reset code triggers whose condition is false after actions settled.
  for (const trigger of codeTriggers) {
    const status = draft.triggerStatus(trigger.ref);
    if (status.armed || trigger.once || typeof trigger.when === "string")
      continue;
    if (evaluateCondition(trigger.when, draft, turn, trigger.package) === "false") {
      draft.recordTrigger(trigger.ref, "reset", turn);
    }
  }

  return problems;
}

export async function runTurnEnds(
  draft: Draft,
  env: AbilityEnv,
): Promise<readonly Problem[]> {
  const problems: Problem[] = [];
  const entries = [...draft.library.turnEnds.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  );
  for (const [pkgId, fn] of entries) {
    const hookProblems = await invokeTurnEnd(pkgId, fn, draft, env);
    problems.push(...hookProblems);
  }
  return problems;
}
