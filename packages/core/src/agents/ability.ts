/**
 * Ability execution, isolated AbilityContext, tool naming and selection.
 */
import type { CoreDeps, FieldsToJsonSchemaFn } from "../deps.js";
import { resolveItem, type Draft } from "../state/index.js";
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
const KERNEL_ITEM_TYPES = new Set([
  "note",
  "character",
  "state",
  "playbook",
  "trigger",
  "type",
  "view",
]);

export interface AbilityEnv {
  readonly turn: number;
  readonly model: Model;
  readonly random: () => number;
  readonly deps: CoreDeps;
  readonly budget: TurnBudget;
  readonly callCache: TurnCallCache;
  /** Turn-level abort signal. When this aborts, execution rethrows abort instead of continuing. */
  readonly signal?: AbortSignal;
}

export type AbilityRunResult =
  | { readonly ok: true; readonly output: Json; readonly cached: boolean }
  | {
      readonly ok: false;
      readonly kind: "invalid-input" | "timeout" | "budget" | "error";
      readonly message: string;
      readonly problem?: Problem;
    };

export interface AbilityRegistry {
  readonly byToolName: ReadonlyMap<string, Ability>;
  readonly toolNameOf: ReadonlyMap<string, string>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function abortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(
    typeof reason === "string" && reason ? reason : "Aborted",
  );
  err.name = "AbortError";
  return err;
}

function copyJson(value: Json): Json {
  const res = toJson(value);
  return res.ok ? res.value : null;
}

function copyItem(item: Item): Item {
  // Items contain plain fields and Json data; toJson deep-copies all nested data.
  const cloned = toJson(item as unknown);
  return cloned.ok ? (cloned.value as unknown as Item) : item;
}

function sanitizeToolName(pkg: string, name: string): string {
  return `${pkg}_${name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

/**
 * Assigns deterministic, valid model tool names once per game from all
 * abilities in the order of their refs. Kernel names are reserved; collisions
 * and overlong names get a short numeric suffix.
 */
export function buildAbilityRegistry(library: Library): AbilityRegistry {
  const abilities = [...library.abilities.values()].sort((a, b) =>
    a.ref.localeCompare(b.ref),
  );
  const nameCounts = new Map<string, number>();
  for (const ability of abilities) {
    nameCounts.set(ability.name, (nameCounts.get(ability.name) ?? 0) + 1);
  }

  const byToolName = new Map<string, Ability>();
  const toolNameOf = new Map<string, string>();
  const used = new Set<string>(HOST_KERNEL_TOOLS);

  for (const ability of abilities) {
    const uniqueBare =
      nameCounts.get(ability.name) === 1 &&
      !used.has(ability.name) &&
      VALID_TOOL_NAME.test(ability.name);

    let candidate = uniqueBare
      ? ability.name
      : sanitizeToolName(ability.package, ability.name);
    if (!candidate) candidate = "ability";

    if (used.has(candidate)) {
      for (let suffix = 2; ; suffix++) {
        const tag = `_${suffix}`;
        const next = `${candidate.slice(0, 64 - tag.length)}${tag}`;
        if (!used.has(next)) {
          candidate = next;
          break;
        }
      }
    }

    used.add(candidate);
    byToolName.set(candidate, ability);
    toolNameOf.set(ability.ref, candidate);
  }

  return { byToolName, toolNameOf };
}

export function selectInitialAbilities(
  library: Library,
  recentAbilities: readonly string[],
  limit = DIRECT_ABILITY_LIMIT,
): string[] {
  const all = [...library.abilities.values()].sort((a, b) =>
    a.ref.localeCompare(b.ref),
  );
  if (all.length <= limit) return all.map((a) => a.ref);

  const suggestedPackages = new Set<string>();
  for (const pkg of library.packages) {
    for (const dep of pkg.suggests) suggestedPackages.add(dep);
  }

  const picked: string[] = [];
  const seen = new Set<string>();
  const add = (ref: string) => {
    if (picked.length >= limit || seen.has(ref) || !library.abilities.has(ref))
      return;
    seen.add(ref);
    picked.push(ref);
  };

  for (const ref of recentAbilities) add(ref);
  for (const ability of all) {
    if (suggestedPackages.has(ability.package)) add(ability.ref);
  }
  for (const ability of all) add(ability.ref);
  return picked;
}

export function abilityToModelTool(
  ability: Ability,
  toolName: string,
  fieldsToJsonSchema: FieldsToJsonSchemaFn,
): ModelTool {
  return {
    name: toolName,
    description: ability.description,
    input: fieldsToJsonSchema(ability.input),
  };
}

function createAbilityContext(
  ownerPackage: string,
  actor: Actor,
  subDraft: Draft,
  signal: AbortSignal,
  isClosed: () => boolean,
  env: AbilityEnv,
): AbilityContext {
  const isVisible = (item: Item) =>
    !item.secret || item.package === ownerPackage;

  const ensureActive = () => {
    if (isClosed() || signal.aborted) {
      throw new Error("AbilityContext is no longer active");
    }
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
    ensureActive();
    if (!env.budget.spend()) {
      throw new Error("Turn call limit or deadline reached");
    }
    if (!fields) {
      const reply = await env.model({
        messages: [{ role: "user", text: prompt }],
        tools: [],
        toolChoice: "none",
        signal,
      });
      ensureActive();
      return reply.text;
    }

    const parsed = env.deps.readFields(fields);
    if (!parsed.ok) {
      throw new Error(
        parsed.field
          ? `Invalid ask field "${parsed.field}": ${parsed.reason}`
          : `Invalid ask fields: ${parsed.reason}`,
      );
    }
    const tool: ModelTool = {
      name: "answer",
      description: "Return the structured answer.",
      input: env.deps.fieldsToJsonSchema(parsed.fields),
    };
    const reply = await env.model({
      messages: [{ role: "user", text: prompt }],
      tools: [tool],
      toolChoice: { tool: "answer" },
      signal,
    });
    ensureActive();
    const call = reply.toolCalls.find((c) => c.name === "answer");
    if (!call) throw new Error("Model did not return a structured answer");
    const clean = toJson(call.input);
    if (!clean.ok || !isRecord(clean.value))
      throw new Error("Model did not return a structured answer");
    const bad = misfitFields(parsed.fields, clean.value);
    if (bad) throw new Error(`Model answer did not fit fields: ${bad}`);
    return clean.value;
  }

  return {
    turn: env.turn,
    signal,
    random(sides: number): number {
      ensureActive();
      if (!Number.isInteger(sides) || sides < 1)
        throw new Error("random(sides) requires a whole number of at least 1");
      const value = Math.floor(env.random() * sides) + 1;
      return Math.min(sides, Math.max(1, value));
    },
    get(state: string): Json | undefined {
      ensureActive();
      const val = subDraft.get(state, { from: ownerPackage, isVisible });
      return val === undefined ? undefined : copyJson(val);
    },
    change(changeRequest): Promise<Json> {
      if (isClosed() || signal.aborted)
        return Promise.reject(new Error("AbilityContext is no longer active"));
      const res = subDraft.change(actor, changeRequest);
      if (!res.ok) return Promise.reject(new Error(res.reason));
      return Promise.resolve(copyJson(res.change.after));
    },
    item(ref: string): Item | undefined {
      ensureActive();
      const res = resolveItem(subDraft.library, subDraft.created, ref, {
        from: ownerPackage,
        isVisible,
        includeCandidates: false,
      });
      if (!res.ok) return undefined;
      const found = subDraft.getItem(res.ref);
      return found && isVisible(found) ? copyItem(found) : undefined;
    },
    items(type: string): readonly Item[] {
      ensureActive();
      const visible = subDraft.allItems().filter(isVisible);
      if (KERNEL_ITEM_TYPES.has(type)) {
        return visible.filter((item) => item.type === type).map(copyItem);
      }
      // Bare custom type names resolve across all active packages per SPEC.md.
      const resolvedType = resolveItem(
        subDraft.library,
        subDraft.created,
        type,
        { isVisible, includeCandidates: false, expectedType: "type" },
      );
      const typeRef = resolvedType.ok ? resolvedType.ref : undefined;
      return visible
        .filter(
          (item) =>
            item.type === "other" &&
            (item.typeName === type ||
              (typeRef !== undefined && item.definedBy === typeRef)),
        )
        .map(copyItem);
    },
    ask,
  };
}

async function runWithTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<
  { readonly timedOut: false; readonly value: T } | { readonly timedOut: true }
> {
  if (parentSignal?.aborted) throw abortError(parentSignal.reason);

  const ac = new AbortController();
  let timedOut = false;
  const onParentAbort = () => ac.abort(parentSignal?.reason ?? abortError());
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    ac.signal.addEventListener(
      "abort",
      () => reject(abortError(ac.signal.reason)),
      { once: true },
    );
    timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error(`Timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  const workPromise = Promise.resolve().then(() => work(ac.signal));
  workPromise.catch(() => {});
  abortPromise.catch(() => {});

  try {
    const value = await Promise.race([workPromise, abortPromise]);
    return { timedOut: false, value };
  } catch (err) {
    if (parentSignal?.aborted) throw abortError(parentSignal.reason);
    if (timedOut) return { timedOut: true };
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    parentSignal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Runs one ability with input validation, same-turn deduplication, isolated
 * draft changes, and a 20s timeout (bounded by the shared turn deadline).
 */
export async function invokeAbility(
  ability: Ability,
  by: Actor,
  rawInput: unknown,
  draft: Draft,
  env: AbilityEnv,
  options: { readonly spendBudget?: boolean } = {},
): Promise<AbilityRunResult> {
  const cleanIn = toJson(rawInput);
  if (!cleanIn.ok || !isRecord(cleanIn.value)) {
    return {
      ok: false,
      kind: "invalid-input",
      message: cleanIn.ok ? "input must be a JSON object" : cleanIn.reason,
    };
  }
  const checkedInput = cleanIn.value;
  const bad = misfitFields(ability.input, checkedInput);
  if (bad) return { ok: false, kind: "invalid-input", message: bad };

  // Same ability + same checked input in the same turn returns the cached output without re-running.
  const cached = env.callCache.find(ability.ref, checkedInput);
  if (cached !== undefined) {
    draft.recordCall(by, ability.ref, checkedInput, cached);
    return { ok: true, output: cached, cached: true };
  }

  if (options.spendBudget && !env.budget.spend()) {
    return {
      ok: false,
      kind: "budget",
      message: "turn call limit or deadline reached",
      problem: {
        level: "error",
        code: "budget-exceeded",
        package: ability.package,
        item: ability.ref,
        message: `Ability "${ability.ref}" skipped: turn call limit or deadline reached`,
      },
    };
  }

  const remaining = env.budget.remainingMs();
  const timeoutMs =
    remaining !== undefined
      ? Math.min(ABILITY_TIMEOUT_MS, remaining)
      : ABILITY_TIMEOUT_MS;

  const subDraft = draft.fork();
  let closed = false;
  const actor: Actor = { kind: "ability", ref: ability.ref };

  try {
    const raced = await runWithTimeout(
      async (signal) => {
        const ctx = createAbilityContext(
          ability.package,
          actor,
          subDraft,
          signal,
          () => closed,
          env,
        );
        // Pass a separate copy so mutating input inside run() cannot affect the log or cache.
        const runInput = copyJson(checkedInput) as Readonly<
          Record<string, Json>
        >;
        return await ability.run(runInput, ctx);
      },
      timeoutMs,
      env.signal,
    );
    closed = true;

    if (raced.timedOut) {
      return {
        ok: false,
        kind: "timeout",
        message: "the ability timed out",
        problem: {
          level: "error",
          code: "ability-timeout",
          package: ability.package,
          item: ability.ref,
          message: `Ability "${ability.ref}" timed out after ${ABILITY_TIMEOUT_MS / 1000}s`,
        },
      };
    }

    const cleanOut = toJson(raced.value);
    if (!cleanOut.ok) {
      return {
        ok: false,
        kind: "error",
        message: "the ability failed",
        problem: {
          level: "error",
          code: "ability-error",
          package: ability.package,
          item: ability.ref,
          message: `Ability "${ability.ref}" returned invalid data: ${cleanOut.reason}`,
        },
      };
    }

    draft.absorb(subDraft);
    draft.recordCall(by, ability.ref, checkedInput, cleanOut.value);
    env.callCache.record(ability.ref, checkedInput, cleanOut.value);
    return { ok: true, output: cleanOut.value, cached: false };
  } catch (err) {
    closed = true;
    if (env.signal?.aborted) throw abortError(env.signal.reason);
    return {
      ok: false,
      kind: "error",
      message: "the ability failed",
      problem: {
        level: "error",
        code: "ability-error",
        package: ability.package,
        item: ability.ref,
        message: `Ability "${ability.ref}" threw: ${errorMessage(err)}`,
      },
    };
  }
}

export async function invokeTurnEnd(
  packageId: string,
  fn: NonNullable<PackageCode["onTurnEnd"]>,
  draft: Draft,
  env: AbilityEnv,
): Promise<readonly Problem[]> {
  const remaining = env.budget.remainingMs();
  const timeoutMs =
    remaining !== undefined
      ? Math.min(ABILITY_TIMEOUT_MS, remaining)
      : ABILITY_TIMEOUT_MS;

  const subDraft = draft.fork();
  let closed = false;
  const actor: Actor = { kind: "turnEnd", ref: packageId };

  try {
    const raced = await runWithTimeout(
      async (signal) => {
        const ctx = createAbilityContext(
          packageId,
          actor,
          subDraft,
          signal,
          () => closed,
          env,
        );
        await fn(ctx);
      },
      timeoutMs,
      env.signal,
    );
    closed = true;

    if (raced.timedOut) {
      return [
        {
          level: "error",
          code: "turn-end-timeout",
          package: packageId,
          message: `onTurnEnd for package "${packageId}" timed out after ${ABILITY_TIMEOUT_MS / 1000}s`,
        },
      ];
    }
    draft.absorb(subDraft);
    return [];
  } catch (err) {
    closed = true;
    return [
      {
        level: "error",
        code: "turn-end-error",
        package: packageId,
        message: `onTurnEnd for package "${packageId}" threw: ${errorMessage(err)}`,
      },
    ];
  }
}
