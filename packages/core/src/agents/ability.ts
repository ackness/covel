/** Package code runner (`runCode`), ability/onTurnEnd invocation, tool naming and selection. */
import type { CoreDeps, FieldsToJsonSchemaFn } from "../deps.js";
import {
  copyItem,
  copyJson,
  errorMessage,
  ownerPackageOf,
  resolveItem,
  type Draft,
} from "../state/index.js";
import type {
  Ability,
  AbilityContext,
  Actor,
  Item,
  Json,
  Library,
  Model,
  ModelTool,
  PackageCode,
  Problem,
} from "../types.js";
import { isRecord, misfitFields, toJson } from "../values.js";
import type { TurnBudget, TurnCallCache } from "./budget.js";

export const ABILITY_TIMEOUT_MS = 20_000;
export const DIRECT_ABILITY_LIMIT = 12;
export const HOST_KERNEL_TOOLS = new Set([
  "look",
  "change",
  "create",
  "plan",
  "happened",
]);

const VALID_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

export interface AbilityEnv {
  readonly turn: number;
  readonly model: Model;
  readonly random: () => number;
  readonly deps: CoreDeps;
  readonly budget: TurnBudget;
  readonly callCache: TurnCallCache;
  readonly signal?: AbortSignal;
}

export interface AbilityRegistry {
  readonly byToolName: ReadonlyMap<string, Ability>;
  readonly toolNameOf: ReadonlyMap<string, string>;
}

export type AbilityCallOutcome =
  | { readonly output: Json; readonly cached: boolean }
  | { readonly error: string; readonly problem?: Problem };

export function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(
    typeof reason === "string" && reason ? reason : "Aborted",
  );
  err.name = "AbortError";
  return err;
}

export function buildAbilityRegistry(library: Library): AbilityRegistry {
  const abilities = [...library.abilities.values()].sort((a, b) =>
    a.ref.localeCompare(b.ref),
  );
  const counts = new Map<string, number>();
  for (const a of abilities) counts.set(a.name, (counts.get(a.name) ?? 0) + 1);

  const byToolName = new Map<string, Ability>();
  const toolNameOf = new Map<string, string>();
  const used = new Set<string>(HOST_KERNEL_TOOLS);

  for (const ability of abilities) {
    const bare =
      counts.get(ability.name) === 1 &&
      !used.has(ability.name) &&
      VALID_TOOL_NAME.test(ability.name);
    let name = bare
      ? ability.name
      : `${ability.package}_${ability.name}`
          .replace(/[^a-zA-Z0-9_-]/g, "_")
          .slice(0, 64) || "ability";
    if (used.has(name)) {
      for (let i = 2; ; i++) {
        const next = `${name.slice(0, 63 - String(i).length)}_${i}`;
        if (!used.has(next)) {
          name = next;
          break;
        }
      }
    }
    used.add(name);
    byToolName.set(name, ability);
    toolNameOf.set(ability.ref, name);
  }
  return { byToolName, toolNameOf };
}

export function selectInitialAbilities(
  library: Library,
  recent: readonly string[],
  limit = DIRECT_ABILITY_LIMIT,
): string[] {
  const all = [...library.abilities.values()].sort((a, b) =>
    a.ref.localeCompare(b.ref),
  );
  if (all.length <= limit) return all.map((a) => a.ref);
  const suggested = new Set(library.packages.flatMap((p) => p.suggests));
  const picked: string[] = [];
  const add = (ref: string) => {
    if (
      picked.length < limit &&
      !picked.includes(ref) &&
      library.abilities.has(ref)
    )
      picked.push(ref);
  };
  for (const ref of recent) add(ref);
  for (const a of all) if (suggested.has(a.package)) add(a.ref);
  for (const a of all) add(a.ref);
  return picked;
}

export function abilityToModelTool(
  ability: Ability,
  toolName: string,
  toSchema: FieldsToJsonSchemaFn,
): ModelTool {
  return {
    name: toolName,
    description: ability.description,
    input: toSchema(ability.input),
  };
}

function makeContext(opts: {
  readonly pkg: string;
  readonly actor: Actor;
  readonly sub: Draft;
  readonly signal: AbortSignal;
  readonly closed: () => boolean;
  readonly env: AbilityEnv;
}): AbilityContext {
  const { pkg, actor, sub, signal, closed, env } = opts;
  const sees = (i: Item) => !i.secret || i.package === pkg;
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
    if (!env.budget.spend())
      throw new Error("Turn call limit or deadline reached");
    if (!fields) {
      const r = await env.model({
        messages: [{ role: "user", text: prompt }],
        tools: [],
        toolChoice: "none",
        signal,
      });
      alive();
      return r.text;
    }
    const parsed = env.deps.readFields(fields);
    if (!parsed.ok) throw new Error(parsed.reason);
    const r = await env.model({
      messages: [{ role: "user", text: prompt }],
      tools: [
        {
          name: "answer",
          description: "Return the structured answer.",
          input: env.deps.fieldsToJsonSchema(parsed.fields),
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
    turn: env.turn,
    signal,
    random(sides) {
      alive();
      if (!Number.isInteger(sides) || sides < 1)
        throw new Error("random(sides) requires a whole number of at least 1");
      return Math.min(sides, Math.max(1, Math.floor(env.random() * sides) + 1));
    },
    get(state) {
      alive();
      const val = sub.get(state, { from: pkg, isVisible: sees });
      return val === undefined ? undefined : copyJson(val);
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
      const res = resolveItem(sub.library, sub.state.created, ref, {
        from: pkg,
        isVisible: sees,
        includeCandidates: false,
      });
      const found = res.ok ? sub.getItem(res.ref) : undefined;
      return found && sees(found) ? copyItem(found) : undefined;
    },
    items(type) {
      alive();
      const visible = sub.allItems().filter(sees);
      const res = resolveItem(sub.library, sub.state.created, type, {
        isVisible: sees,
        includeCandidates: false,
        expectedType: "type",
      });
      const typeRef = res.ok ? res.ref : undefined;
      return visible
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

/** Forks draft, limits time, closes context on exit, and absorbs only on success. */
export async function runCode<T>(
  draft: Draft,
  actor: Actor,
  env: AbilityEnv,
  work: (ctx: AbilityContext) => Promise<T> | T,
): Promise<
  | { readonly value: T }
  | { readonly failure: string; readonly timedOut: boolean }
> {
  if (env.signal?.aborted) throw abortError(env.signal.reason);
  const sub = draft.fork();
  const ac = new AbortController();
  let closed = false;
  let timedOut = false;

  const onParent = () => ac.abort(env.signal?.reason ?? abortError());
  env.signal?.addEventListener("abort", onParent, { once: true });
  const timeoutMs = Math.min(
    ABILITY_TIMEOUT_MS,
    env.budget.remainingMs() ?? ABILITY_TIMEOUT_MS,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    ac.signal.addEventListener(
      "abort",
      () => reject(abortError(ac.signal.reason)),
      { once: true },
    );
    timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error(`timed out after ${ABILITY_TIMEOUT_MS / 1000}s`));
    }, timeoutMs);
  });

  const ctx = makeContext({
    pkg: ownerPackageOf(actor)!,
    actor,
    sub,
    signal: ac.signal,
    closed: () => closed,
    env,
  });
  const task = Promise.resolve().then(() => work(ctx));
  task.catch(() => {});
  deadline.catch(() => {});

  try {
    const value = await Promise.race([task, deadline]);
    closed = true;
    draft.absorb(sub);
    return { value };
  } catch (err) {
    closed = true;
    if (env.signal?.aborted) throw abortError(env.signal.reason);
    return { failure: errorMessage(err), timedOut };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    env.signal?.removeEventListener("abort", onParent);
  }
}

export async function invokeAbility(
  draft: Draft,
  ability: Ability,
  by: Actor,
  rawInput: unknown,
  env: AbilityEnv & { readonly spendBudget?: boolean },
): Promise<AbilityCallOutcome> {
  const cleanIn = toJson(rawInput);
  if (!cleanIn.ok || !isRecord(cleanIn.value))
    return {
      error: cleanIn.ok ? "input must be a JSON object" : cleanIn.reason,
    };
  const input = cleanIn.value;
  const bad = misfitFields(ability.input, input);
  if (bad) return { error: bad };

  const cached = env.callCache.find(ability.ref, input);
  if (cached !== undefined) {
    draft.push({
      type: "call",
      by,
      ability: ability.ref,
      input,
      output: cached,
    });
    return { output: cached, cached: true };
  }
  if (env.spendBudget && !env.budget.spend()) {
    return {
      error: "turn call limit or deadline reached",
      problem: {
        level: "error",
        package: ability.package,
        item: ability.ref,
        message: `Ability "${ability.ref}" skipped: turn call limit or deadline reached`,
      },
    };
  }

  const res = await runCode(
    draft,
    { kind: "ability", ref: ability.ref },
    env,
    async (ctx) => {
      const raw = await ability.run(
        copyJson(input) as Readonly<Record<string, Json>>,
        ctx,
      );
      const out = toJson(raw);
      if (!out.ok) throw new Error(`returned invalid data: ${out.reason}`);
      return out.value;
    },
  );

  if ("failure" in res) {
    return {
      error: res.timedOut ? "the ability timed out" : "the ability failed",
      problem: {
        level: "error",
        package: ability.package,
        item: ability.ref,
        message: `Ability "${ability.ref}" ${res.timedOut ? res.failure : `threw: ${res.failure}`}`,
      },
    };
  }
  draft.push({
    type: "call",
    by,
    ability: ability.ref,
    input,
    output: res.value,
  });
  env.callCache.record(ability.ref, input, res.value);
  return { output: res.value, cached: false };
}

export async function invokeTurnEnd(
  draft: Draft,
  packageId: string,
  fn: NonNullable<PackageCode["onTurnEnd"]>,
  env: AbilityEnv,
): Promise<Problem | undefined> {
  const res = await runCode(
    draft,
    { kind: "turnEnd", ref: packageId },
    env,
    (ctx) => fn(ctx),
  );
  return "failure" in res
    ? {
        level: "error",
        package: packageId,
        message: `onTurnEnd for package "${packageId}" ${res.timedOut ? res.failure : `threw: ${res.failure}`}`,
      }
    : undefined;
}
