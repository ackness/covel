/** Trigger execution (sorted by `<`, single fixed-point loop) and onTurnEnd hooks. */
import {
  invokeAbility,
  invokeTurnEnd,
  type AbilityEnv,
} from "../agents/ability.js";
import { cmpRef, type Draft } from "../state/index.js";
import type { Actor, TriggerAction, TriggerItem } from "../types.js";
import { evaluateCondition } from "./eval.js";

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
  for (const action of trigger.do) {
    if (!(await runAction(trigger, actor, action, draft, env))) break;
  }
}

async function runAction(
  trigger: TriggerItem,
  actor: Actor,
  action: TriggerAction,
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
  opts: {
    env: AbilityEnv;
    keeperHappened: ReadonlySet<string>;
    keeperJudged: boolean;
  },
): Promise<void> {
  const { env, keeperHappened, keeperJudged } = opts;
  const triggers = [...draft.library.items.values()]
    .filter((i): i is TriggerItem => i.type === "trigger")
    .sort((a, b) => cmpRef(a.ref, b.ref));

  if (keeperJudged) {
    for (const t of triggers) {
      if (typeof t.when !== "string" || t.secret) continue;
      if (keeperHappened.has(t.ref)) {
        if (canTriggerFire(t, draft)) await fireTrigger(t, draft, env);
      } else if (!t.once && !draft.triggerStatus(t.ref).armed) {
        draft.push({ type: "trigger", trigger: t.ref, status: "reset" });
      }
    }
  }

  const codeTriggers = triggers.filter((t) => typeof t.when !== "string");
  let fired = true;
  while (fired) {
    fired = false;
    for (const t of codeTriggers) {
      if (typeof t.when === "string") continue;
      const truth = evaluateCondition(t.when, draft);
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
