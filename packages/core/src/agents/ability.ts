/**
 * Ability execution, AbilityContext construction, tool naming and selection.
 */
import type { CoreDeps, FieldsToJsonSchemaFn } from "../deps.js";
import {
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
import { isRecord, misfitFields } from "../values.js";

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
  /** Turn-level abort signal. When this aborts, execution rethrows abort instead of continuing. */
  readonly signal?: AbortSignal;
}

export type AbilityRunResult =
  | { readonly ok: true; readonly output: Json }
  | {
      readonly ok: false;
      readonly kind: "invalid-input" | "timeout" | "error";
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

function sanitizeToolName(pkg: string, name: string): string {
  const joined = `${pkg}_${name}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  return joined.slice(0, 64);
}

/**
 * Assigns deterministic, valid model tool names to all abilities in a library.
 * Uses the bare ability name when unique and not a kernel tool; otherwise
 * package and name joined with "_" in the allowed alphabet.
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
      let suffix = 2;
      while (true) {
        const tag = `_${suffix}`;
        const next = `${candidate.slice(0, 64 - tag.length)}${tag}`;
        if (!used.has(next)) {
          candidate = next;
          break;
        }
        suffix++;
      }
    }

    used.add(candidate);
    byToolName.set(candidate, ability);
    toolNameOf.set(ability.ref, candidate);
  }

  return { byToolName, toolNameOf };
}

/**
 * Picks up to `limit` abilities to expose directly to the host. When more exist,
 * recently used abilities and abilities from suggested packages come first.
 */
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
  async function ask(prompt: string): Promise<string>;
  async function ask(
    prompt: string,
    fields: Readonly<Record<string, Json>>,
  ): Promise<Readonly<Record<string, Json>>>;
  async function ask(
    prompt: string,
    fields?: Readonly<Record<string, Json>>,
  ): Promise<string | Readonly<Record<string, Json>>> {
    if (signal.aborted || isClosed()) throw abortError(signal.reason);
    if (!fields) {
      const reply = await env.model({
        messages: [{ role: "user", text: prompt }],
        tools: [],
        toolChoice: "none",
        signal,
      });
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
    const call = reply.toolCalls.find((c) => c.name === "answer");
    if (!call || !isRecord(call.input)) {
      throw new Error("Model did not return a structured answer");
    }
    const bad = misfitFields(parsed.fields, call.input);
    if (bad) {
      throw new Error(`Model answer did not fit fields: ${bad}`);
    }
    return call.input;
  }

  return {
    turn: env.turn,
    signal,
    random(sides: number): number {
      if (!Number.isInteger(sides) || sides < 1) {
        throw new Error("random(sides) requires a whole number of at least 1");
      }
      const value = Math.floor(env.random() * sides) + 1;
      return Math.min(sides, Math.max(1, value));
    },
    get(state: string): Json | undefined {
      return subDraft.get(state, { from: ownerPackage });
    },
    change(changeRequest): Promise<Json> {
      if (isClosed() || signal.aborted) {
        return Promise.reject(new Error("ability is no longer active"));
      }
      const res = subDraft.change(actor, changeRequest);
      if (!res.ok) return Promise.reject(new Error(res.reason));
      return Promise.resolve(res.change.after);
    },
    item(ref: string): Item | undefined {
      const res = resolveItem(subDraft.library, subDraft.created, ref, {
        from: ownerPackage,
      });
      return res.ok ? subDraft.getItem(res.ref) : undefined;
    },
    items(type: string): readonly Item[] {
      const all = subDraft.allItems();
      const kernelTypes = new Set([
        "note",
        "character",
        "state",
        "playbook",
        "trigger",
        "type",
        "view",
      ]);
      if (kernelTypes.has(type)) {
        return all.filter((item) => item.type === type);
      }
      const resolvedType = resolveItem(
        subDraft.library,
        subDraft.created,
        type,
        { from: ownerPackage, expectedType: "type" },
      );
      const typeRef = resolvedType.ok ? resolvedType.ref : undefined;
      return all.filter(
        (item) =>
          item.type === "other" &&
          (item.typeName === type ||
            (typeRef !== undefined && item.definedBy === typeRef)),
      );
    },
    ask,
  };
}

async function runWithTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<{ readonly timedOut: false; readonly value: T } | { readonly timedOut: true }> {
  if (parentSignal?.aborted) throw abortError(parentSignal.reason);

  const ac = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    ac.abort(parentSignal?.reason ?? abortError());
  };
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

  // Prevent unhandled rejections if work resolves before abortPromise or vice versa.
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
 * Runs one ability in an isolated child draft with a 20s timeout.
 * On failure or timeout, all changes made by the ability are discarded and a
 * Problem is returned; turn-level aborts propagate so the whole turn cancels.
 */
export async function invokeAbility(
  ability: Ability,
  by: Actor,
  rawInput: unknown,
  draft: Draft,
  env: AbilityEnv,
): Promise<AbilityRunResult> {
  if (!isRecord(rawInput)) {
    return {
      ok: false,
      kind: "invalid-input",
      message: "input must be a JSON object",
    };
  }
  const bad = misfitFields(ability.input, rawInput);
  if (bad) {
    return {
      ok: false,
      kind: "invalid-input",
      message: bad,
    };
  }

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
        return await ability.run(rawInput as Readonly<Record<string, never>>, ctx);
      },
      ABILITY_TIMEOUT_MS,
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

    const output: Json = raced.value === undefined ? null : raced.value;
    draft.absorb(subDraft);
    draft.recordCall(by, ability.ref, rawInput, output);
    return { ok: true, output };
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

/**
 * Runs one package's onTurnEnd hook in an isolated child draft with a 20s timeout.
 * Failures become problems and drop that hook's own changes.
 */
export async function invokeTurnEnd(
  packageId: string,
  fn: NonNullable<PackageCode["onTurnEnd"]>,
  draft: Draft,
  env: AbilityEnv,
): Promise<readonly Problem[]> {
  const subDraft = draft.fork();
  let closed = false;
  const actor: Actor = { kind: "ability", ref: `${packageId}#onTurnEnd` };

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
      ABILITY_TIMEOUT_MS,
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
