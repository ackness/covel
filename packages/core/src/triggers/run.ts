/** Trigger execution (sorted by ref, three-valued, edge/reset/once, fixed-point) and onTurnEnd. */
import {
  invokeAbility,
  invokeTurnEnd,
  type AbilityEnv,
} from "../agents/ability.js";
import type { Draft } from "../state/index.js";
import type { Actor, Problem, TriggerAction, TriggerItem } from "../types.js";
import { evaluateCondition } from "./eval.js";

export const canTriggerFire = (
  t: TriggerItem,
  draft: Draft,
  turn: number,
): boolean => {
  const s = draft.triggerStatus(t.ref);
  return !(t.once && s.firedEver) && s.armed && s.lastFiredTurn !== turn;
};

/** Logs `fired`, runs actions in order, and stops this trigger if an action fails. */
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
  ctx: { draft: Draft; env: AbilityEnv; problems: Problem[] },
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
    const before = draft.problems.length;
    const res = draft.change(actor, {
      state: action.state,
      set: action.kind === "set" ? action.value : undefined,
      add: action.kind === "add" ? action.value : undefined,
      why: `trigger ${trigger.ref}`,
    });
    if (typeof res !== "string") return true;
    return draft.problems.length > before
      ? false
      : fail(
          `Trigger "${trigger.ref}" failed to ${action.kind} "${action.state}": ${res}`,
        );
  }
  const abRes = draft.library.resolveAbility(action.ability, trigger.package);
  const ability = abRes.ok ? draft.library.abilities.get(abRes.ref) : undefined;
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
  opts: {
    turn: number;
    env: AbilityEnv;
    keeperHappened: ReadonlySet<string>;
    keeperJudged: boolean;
  },
): Promise<readonly Problem[]> {
  const { turn, env, keeperHappened, keeperJudged } = opts;
  const problems: Problem[] = [];
  const triggers = [...draft.library.items.values()]
    .filter((i): i is TriggerItem => i.type === "trigger")
    .sort((a, b) => a.ref.localeCompare(b.ref));
  const codeTriggers = triggers.filter((t) => typeof t.when !== "string");

  if (keeperJudged) {
    for (const t of triggers) {
      if (typeof t.when !== "string" || t.secret) continue;
      if (keeperHappened.has(t.ref)) {
        if (canTriggerFire(t, draft, turn))
          await fireTrigger(t, draft, env, problems);
      } else if (!t.once && !draft.triggerStatus(t.ref).armed) {
        draft.push({ type: "trigger", trigger: t.ref, status: "reset" });
      }
    }
  }

  const resetFalse = () => {
    for (const t of codeTriggers) {
      if (
        t.once ||
        draft.triggerStatus(t.ref).armed ||
        typeof t.when === "string"
      )
        continue;
      if (evaluateCondition(t.when, draft, turn) === "false") {
        draft.push({ type: "trigger", trigger: t.ref, status: "reset" });
      }
    }
  };

  resetFalse();
  let fired = true;
  while (fired) {
    fired = false;
    for (const t of codeTriggers) {
      if (typeof t.when === "string" || !canTriggerFire(t, draft, turn))
        continue;
      if (evaluateCondition(t.when, draft, turn) !== "true") continue;
      fired = true;
      await fireTrigger(t, draft, env, problems);
    }
  }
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
