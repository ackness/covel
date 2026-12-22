/** Package code runner (`runCode`), isolated AbilityContext, and ability/onTurnEnd invocation. */
import { fieldsToJsonSchema, readFields } from "../items/index.js";
import {
  copyItem,
  copyJson,
  errorMessage,
  ownerPackageOf,
  type Draft,
} from "../state/index.js";
import type {
  Ability,
  AbilityContext,
  Actor,
  Json,
  Model,
  PackageCode,
} from "../types.js";
import { isRecord, misfitFields, toJson } from "../values.js";
import {
  abortError,
  callModel,
  withSignal,
  type CallBudget,
  type TurnCallCache,
} from "./budget.js";

export interface AbilityEnv {
  readonly model: Model;
  readonly random: () => number;
  readonly budget: CallBudget;
  readonly callCache: TurnCallCache;
  readonly signal: AbortSignal;
  readonly codeMs: number;
  /** Default true (host cancels the turn); false during settle so timeouts become problems. */
  readonly throwOnAbort?: boolean;
}

export type AbilityCallOutcome =
  { readonly output: Json } | { readonly error: string };

function makeContext(
  sub: Draft,
  actor: Actor,
  signal: AbortSignal,
  closed: () => boolean,
  env: AbilityEnv,
): AbilityContext {
  const pkg = ownerPackageOf(actor)!;
  const alive = () => {
    if (closed() || signal.aborted)
      throw new Error("AbilityContext is no longer active");
  };

  async function ask(prompt: string): Promise<string>;
  async function ask(
    prompt: string,
    fields: Readonly<Record<string, Json>>,
  ): Promise<Readonly<Record<string, Json>>>;
  async function ask(
    prompt: string,
    fields?: Readonly<Record<string, Json>>,
  ): Promise<string | Readonly<Record<string, Json>>> {
    alive();
    if (!env.budget.spend()) throw new Error("Call limit reached");
    if (!fields) {
      const r = await callModel(env.model, {
        messages: [{ role: "user", text: prompt }],
        tools: [],
        toolChoice: "none",
        signal,
      });
      alive();
      return r.text;
    }
    const parsed = readFields(fields);
    if (!parsed.ok) throw new Error(parsed.reason);
    const r = await callModel(env.model, {
      messages: [{ role: "user", text: prompt }],
      tools: [
        {
          name: "answer",
          description: "Return the structured answer.",
          input: fieldsToJsonSchema(parsed.fields),
        },
      ],
      toolChoice: { tool: "answer" },
      signal,
    });
    alive();
    const call = r.toolCalls.find((c) => c.name === "answer");
    const clean = call ? toJson(call.input) : undefined;
    if (!clean?.ok || !isRecord(clean.value))
      throw new Error("Model did not return a structured answer");
    const bad = misfitFields(parsed.fields, clean.value);
    if (bad) throw new Error(`Model answer did not fit fields: ${bad}`);
    return clean.value;
  }

  return {
    turn: sub.turn,
    signal,
    random(sides) {
      alive();
      if (!Number.isInteger(sides) || sides < 1)
        throw new Error("random(sides) requires a whole number of at least 1");
      return Math.min(sides, Math.max(1, Math.floor(env.random() * sides) + 1));
    },
    get(state) {
      alive();
      const v = sub.value(actor, state);
      return v === undefined ? undefined : copyJson(v);
    },
    change(req) {
      if (closed() || signal.aborted)
        return Promise.reject(new Error("AbilityContext is no longer active"));
      const res = sub.change(actor, req);
      return typeof res === "string"
        ? Promise.reject(new Error(res))
        : Promise.resolve(copyJson(res.change.after));
    },
    item(ref) {
      alive();
      const lib = sub.viewFor(actor);
      const res = lib.resolve(ref, pkg);
      return res.ok ? copyItem(lib.items.get(res.ref)!) : undefined;
    },
    items(type) {
      alive();
      const lib = sub.viewFor(actor);
      const res = lib.resolve(type);
      const typeRef =
        res.ok && lib.items.get(res.ref)?.type === "type" ? res.ref : undefined;
      return [...lib.items.values()]
        .filter((i) =>
          i.type === "other"
            ? i.typeName === type ||
              (typeRef !== undefined && i.definedBy === typeRef)
            : i.type === type,
        )
        .map(copyItem);
    },
    ask,
  };
}

/**
 * Forks draft, bounds execution with `AbortSignal.any([env.signal, timeout])`,
 * closes context on exit, absorbs events only on success, and always forwards
 * any child problems (e.g. a throwing guard) to the parent draft.
 */
export async function runCode<T>(
  draft: Draft,
  actor: Actor,
  env: AbilityEnv,
  work: (ctx: AbilityContext) => Promise<T> | T,
): Promise<
  | { readonly value: T }
  | { readonly failure: string; readonly timedOut: boolean }
> {
  if (env.signal.aborted) {
    if (env.throwOnAbort !== false) throw abortError(env.signal.reason);
    return { failure: "timed out", timedOut: true };
  }
  const sub = draft.fork();
  const timeout = AbortSignal.timeout(env.codeMs);
  const signal = AbortSignal.any([env.signal, timeout]);
  let closed = false;
  const ctx = makeContext(sub, actor, signal, () => closed, env);

  try {
    const value = await withSignal(
      Promise.resolve().then(() => work(ctx)),
      signal,
    );
    closed = true;
    draft.absorb(sub);
    return { value };
  } catch (err) {
    closed = true;
    // Keep child diagnostics (e.g. throwing guard) even though child events are dropped.
    draft.problems.push(...sub.problems);
    if (env.signal.aborted) {
      if (env.throwOnAbort !== false) throw abortError(env.signal.reason);
      return { failure: "timed out", timedOut: true };
    }
    const timedOut = timeout.aborted;
    return {
      failure: timedOut ? `timed out after ${env.codeMs}ms` : errorMessage(err),
      timedOut,
    };
  }
}

export async function invokeAbility(
  draft: Draft,
  ability: Ability,
  by: Actor,
  rawInput: unknown,
  env: AbilityEnv & { readonly spendBudget?: boolean },
): Promise<AbilityCallOutcome> {
  // Capture metadata and run function up front; invoke without a receiver.
  const { ref, package: pkg, input: inputSpec, run } = ability;
  const cleanIn = toJson(rawInput);
  if (!cleanIn.ok || !isRecord(cleanIn.value))
    return {
      error: cleanIn.ok ? "input must be a JSON object" : cleanIn.reason,
    };
  const input = cleanIn.value;
  const bad = misfitFields(inputSpec, input);
  if (bad) return { error: bad };

  const cached = env.callCache.find(ref, input);
  if (cached !== undefined) {
    draft.push({
      type: "call",
      by,
      ability: ref,
      input,
      output: cached,
    });
    return { output: cached };
  }
  if (env.signal.aborted && env.throwOnAbort === false) {
    draft.problems.push({
      level: "error",
      package: pkg,
      item: ref,
      message: `Ability "${ref}" skipped: timed out`,
    });
    return { error: "the ability timed out" };
  }
  if (env.spendBudget && !env.budget.spend()) {
    draft.problems.push({
      level: "error",
      package: pkg,
      item: ref,
      message: `Ability "${ref}" skipped: call limit reached`,
    });
    return { error: "call limit reached" };
  }

  const res = await runCode(
    draft,
    { kind: "ability", ref },
    env,
    async (ctx) => {
      const out = toJson(
        await run(copyJson(input) as Readonly<Record<string, Json>>, ctx),
      );
      if (!out.ok) throw new Error(`returned invalid data: ${out.reason}`);
      return out.value;
    },
  );
  if ("failure" in res) {
    draft.problems.push({
      level: "error",
      package: pkg,
      item: ref,
      message: `Ability "${ref}" ${res.timedOut ? res.failure : `threw: ${res.failure}`}`,
    });
    return {
      error: res.timedOut ? "the ability timed out" : "the ability failed",
    };
  }
  draft.push({
    type: "call",
    by,
    ability: ref,
    input,
    output: res.value,
  });
  env.callCache.record(ref, input, res.value);
  return { output: res.value };
}

export async function invokeTurnEnd(
  draft: Draft,
  packageId: string,
  fn: NonNullable<PackageCode["onTurnEnd"]>,
  env: AbilityEnv,
): Promise<void> {
  const res = await runCode(
    draft,
    { kind: "turnEnd", ref: packageId },
    env,
    (ctx) => fn(ctx),
  );
  if ("failure" in res) {
    draft.problems.push({
      level: "error",
      package: packageId,
      message: `onTurnEnd for package "${packageId}" ${res.timedOut ? res.failure : `threw: ${res.failure}`}`,
    });
  }
}
