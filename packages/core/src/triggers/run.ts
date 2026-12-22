/** Trigger execution (sorted by ref, three-valued, edge/reset/once, fixed-point) and onTurnEnd. */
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
  readonly keeperHappened: ReadonlySet<string>;
  readonly keeperJudged: boolean;
}

export function canTriggerFire(
  trigger: TriggerItem,
  draft: Draft,
  turn: number,
): boolean {
  const status = draft.triggerStatus(trigger.ref);
  return (
    !(trigger.once && status.firedEver) &&
    status.armed &&
    status.lastFiredTurn !== turn
  );
}

/** Logs `fired`, runs actions in order, and skips the rest of this trigger if an action fails. */
export async function fireTrigger(
  trigger: TriggerItem,
  draft: Draft,
  env: AbilityEnv,
  problems: Problem[],
): Promise<void> {
  draft.push({ type: "trigger", trigger: trigger.ref, status: "fired" });
  const actor: Actor = { kind: "trigger", ref: trigger.ref };
  for (const action of trigger.do) {
    if (!(await runAction(trigger, actor, action, { draft, env, problems })))
      break;
  }
}

async function runAction(
  trigger: TriggerItem,
  actor: Actor,
  action: TriggerAction,
  ctx: {
    readonly draft: Draft;
    readonly env: AbilityEnv;
    readonly problems: Problem[];
  },
): Promise<boolean> {
  const { draft, env, problems } = ctx;
  const fail = (message: string) => {
    problems.push({
      level: "error",
      package: trigger.package,
      item: trigger.ref,
      message,
    });
    return false;
  };

  if (action.kind === "tell") {
    draft.push({ type: "tell", from: trigger.ref, text: action.text });
    return true;
  }
  if (action.kind === "set" || action.kind === "add") {
    const beforeProblems = draft.problems.length;
    const res = draft.change(actor, {
      state: action.state,
      set: action.kind === "set" ? action.value : undefined,
      add: action.kind === "add" ? action.value : undefined,
      why: `trigger ${trigger.ref}`,
    });
    if (typeof res !== "string") return true;
    // Guard errors were already recorded on draft.problems.
    if (draft.problems.length > beforeProblems) return false;
    return fail(
      `Trigger "${trigger.ref}" failed to ${action.kind} "${action.state}": ${res}`,
    );
  }

  const ability = resolveAbility(
    draft.library,
    action.ability,
    trigger.package,
  );
  if (!ability)
    return fail(
      `Trigger "${trigger.ref}" could not find ability "${action.ability}"`,
    );
  const res = await invokeAbility(draft, ability, actor, action.input, {
    ...env,
    spendBudget: true,
  });
  if (!("error" in res)) return true;
  if (res.problem) problems.push(res.problem);
  else
    fail(
      `Trigger "${trigger.ref}" failed to call "${ability.ref}": ${res.error}`,
    );
  return false;
}

export async function runTriggers(
  draft: Draft,
  options: RunTriggersOptions,
): Promise<readonly Problem[]> {
  const { turn, env, keeperHappened, keeperJudged } = options;
  const problems: Problem[] = [];
  const triggers = draft
    .allItems()
    .filter((i): i is TriggerItem => i.type === "trigger")
    .sort((a, b) => a.ref.localeCompare(b.ref));

  const codeTriggers = triggers.filter((t) => typeof t.when !== "string");

  // 1. Public sentence triggers judged by the keeper (secret ones already ran during host happened).
  if (keeperJudged) {
    for (const trigger of triggers) {
      if (typeof trigger.when !== "string" || trigger.secret) continue;
      if (keeperHappened.has(trigger.ref)) {
        if (canTriggerFire(trigger, draft, turn))
          await fireTrigger(trigger, draft, env, problems);
      } else if (!trigger.once && !draft.triggerStatus(trigger.ref).armed) {
        draft.push({ type: "trigger", trigger: trigger.ref, status: "reset" });
      }
    }
  }

  const resetFalse = () => {
    for (const trigger of codeTriggers) {
      if (
        trigger.once ||
        draft.triggerStatus(trigger.ref).armed ||
        typeof trigger.when === "string"
      )
        continue;
      if (
        evaluateCondition(trigger.when, draft, turn, trigger.package) ===
        "false"
      ) {
        draft.push({ type: "trigger", trigger: trigger.ref, status: "reset" });
      }
    }
  };

  // 2. Reset already-false triggers so a chain in this turn can fire them on a new edge.
  resetFalse();

  // 3. Fire code triggers repeatedly until fixed point; each fires at most once a turn.
  let fired = true;
  while (fired) {
    fired = false;
    for (const trigger of codeTriggers) {
      if (
        typeof trigger.when === "string" ||
        !canTriggerFire(trigger, draft, turn)
      )
        continue;
      if (
        evaluateCondition(trigger.when, draft, turn, trigger.package) !== "true"
      )
        continue;
      fired = true;
      await fireTrigger(trigger, draft, env, problems);
    }
  }

  // 4. Reset triggers whose condition is false once actions settle.
  resetFalse();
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
    const prob = await invokeTurnEnd(draft, pkgId, fn, env);
    if (prob) problems.push(prob);
  }
  return problems;
}
