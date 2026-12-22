/** Trigger execution (sorted by `<`, single fixed-point loop) and onTurnEnd hooks. */
import {
  invokeAbility,
  invokeTurnEnd,
  type AbilityEnv,
} from "../agents/ability.js";
import { cmpRef, type Draft } from "../state/index.js";
import type { Actor, TriggerAction, TriggerItem } from "../types.js";
import { evaluateCondition, type Truth } from "./eval.js";

export interface TriggerJudgement {
  readonly watched: ReadonlySet<string>;
  readonly happened: ReadonlySet<string>;
}

export const canTriggerFire = (t: TriggerItem, draft: Draft): boolean => {
  const s = draft.triggerStatus(t.ref);
  return !(t.once && s.firedEver) && s.armed && s.lastFiredTurn !== draft.turn;
};

/** Logs `fired`, runs actions in order, and skips the rest of this trigger on failure. */
export async function fireTrigger(
  trigger: TriggerItem,
  draft: Draft,
  env: AbilityEnv,
): Promise<void> {
  draft.push({ type: "trigger", trigger: trigger.ref, status: "fired" });
  const actor: Actor = { kind: "trigger", ref: trigger.ref };
  const gives = trigger.do.filter(
    (a): a is Extract<TriggerAction, { kind: "give" }> => a.kind === "give",
  );
  let gave = false;
  for (const action of trigger.do) {
    if (action.kind === "give") {
      if (gave) continue;
      gave = true;
      if (!runGiveBatch(trigger, actor, gives, draft)) break;
      continue;
    }
    if (!(await runAction(trigger, actor, action, draft, env))) break;
  }
}

function runGiveBatch(
  trigger: TriggerItem,
  actor: Actor,
  gives: readonly Extract<TriggerAction, { kind: "give" }>[],
  draft: Draft,
): boolean {
  const res = draft.give(actor, {
    gives: gives.map(({ thing, from, to, count }) => ({
      thing,
      from,
      to,
      count,
    })),
    why: trigger.secret ? "" : trigger.name,
  });
  if (typeof res !== "string") return true;
  draft.problems.push({
    level: "error",
    package: trigger.package,
    item: trigger.ref,
    message: `Trigger "${trigger.ref}" failed to give: ${res}`,
  });
  return false;
}

async function runAction(
  trigger: TriggerItem,
  actor: Actor,
  action: Exclude<TriggerAction, { kind: "give" }>,
  draft: Draft,
  env: AbilityEnv,
): Promise<boolean> {
  const fail = (message: string) => {
    draft.problems.push({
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
      ...(action.kind === "set"
        ? { set: action.value }
        : { add: action.value }),
      why: trigger.secret ? "" : trigger.name,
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
  const before = draft.problems.length;
  const res = await invokeAbility(draft, ability, actor, action.input, {
    ...env,
    spendBudget: true,
  });
  if (!("error" in res)) return true;
  if (draft.problems.length === before) {
    fail(
      `Trigger "${trigger.ref}" failed to call "${ability.ref}": ${res.error}`,
    );
  }
  return false;
}

export async function runTriggers(
  draft: Draft,
  env: AbilityEnv,
  judged?: TriggerJudgement,
): Promise<void> {
  const triggers = [...draft.library.items.values()]
    .filter((i): i is TriggerItem => i.type === "trigger")
    .sort((a, b) => cmpRef(a.ref, b.ref));

  const truthOf = (t: TriggerItem): Truth =>
    typeof t.when === "string"
      ? judged?.watched.has(t.ref)
        ? judged.happened.has(t.ref)
        : undefined
      : evaluateCondition(t.when, draft, t.package);

  let fired = true;
  while (fired) {
    fired = false;
    for (const t of triggers) {
      const truth = truthOf(t);
      const status = draft.triggerStatus(t.ref);
      if (truth === false && !status.armed && !t.once) {
        draft.push({ type: "trigger", trigger: t.ref, status: "reset" });
      } else if (truth === true && canTriggerFire(t, draft)) {
        fired = true;
        await fireTrigger(t, draft, env);
      }
    }
  }
}

export async function runTurnEnds(
  draft: Draft,
  env: AbilityEnv,
): Promise<void> {
  const entries = [...draft.library.turnEnds.entries()].sort(([a], [b]) =>
    cmpRef(a, b),
  );
  for (const [pkgId, fn] of entries) await invokeTurnEnd(draft, pkgId, fn, env);
}
