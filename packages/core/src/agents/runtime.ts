/**
 * Function runtime runner (`runRuntime`), permission-enforced `RuntimeContext`,
 * YAML-shaped item projection, log-backed `call` deduplication, and
 * dependency-ordered `after` execution with independent timeouts.
 */
import { KERNEL_TYPES, locate, restrictLibrary } from "../items/index.js";
import { parseRef } from "../refs.js";
import {
  cmpRef,
  copyJson,
  errorMessage,
  presentHeldBy,
  presentItemForCode,
  resolveRuntimeHolder,
  runtimeCanSeeItem,
  runtimeSeesSecretOrPublic,
  runtimeStateView,
  type Draft,
} from "../state/index.js";
import {
  hasStoryThisTurn,
  publicEffectFailure,
  runConditionTriggers,
  runEffect,
  type EffectFailure,
} from "../triggers/index.js";
import {
  READ_KINDS,
  type Actor,
  type AfterEvent,
  type CodeItem,
  type DecisionModel,
  type Item,
  type Json,
  type Library,
  type Model,
  type Runtime,
  type RuntimeContext,
  type RuntimeFn,
  type RuntimeStory,
} from "../types.js";
import { isRecord, misfitFields, sameJson, toJson } from "../values.js";
import { abortError, withSignal } from "./budget.js";
import { askJudge, normalizeAskRequest } from "./judge.js";
import { createFromRuntime } from "./runtime-create.js";

const MAX_NOTICE = 300;
const MAX_TELL = 1_000;
const ITEM_READ_KINDS = new Set<string>(
  READ_KINDS.filter((k) => k !== "story"),
);

export interface RuntimeEnv {
  readonly random: () => number;
  readonly signal?: AbortSignal;
  readonly codeMs: number;
  readonly judge?: Model | DecisionModel;
  /** Mutable per-turn counter keyed by runtime ref (survives sub-draft rollbacks). */
  readonly askCounts?: Map<string, number>;
  readonly language?: string;
}

export type RuntimeCallOutcome =
  { readonly output: Json } | { readonly error: string };

function matchReadableType(rawType: string, rt: Runtime): string | undefined {
  if (rt.reads.types.includes(rawType)) return rawType;
  if (rawType.includes("#")) return undefined;
  const ownRef = `${rt.package}#${rawType}`;
  if (rt.reads.types.includes(ownRef)) return ownRef;
  const matches = rt.reads.types.filter(
    (ref) => ref.slice(ref.indexOf("#") + 1) === rawType,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function makeContext(
  outerDraft: Draft,
  sub: Draft,
  rt: Runtime,
  signal: AbortSignal,
  closed: () => boolean,
  waiting: Set<{ readonly question: string }>,
  env: RuntimeEnv,
): RuntimeContext {
  const pkg = rt.package;
  const actor: Actor = { kind: "runtime", ref: rt.ref };
  const askCounts =
    env.askCounts ??
    new Map(outerDraft.state.asksByTurn.get(outerDraft.turn) ?? []);
  const hasAnyItemRead =
    rt.reads.kinds.some((k) => k !== "story") ||
    rt.reads.types.length > 0 ||
    rt.reads.refs.length > 0;

  const alive = () => {
    if (closed() || signal.aborted)
      throw new Error("RuntimeContext is no longer active");
  };
  const sees = (item: Item) => runtimeSeesSecretOrPublic(item, rt);
  const present = (item: Item): CodeItem =>
    presentItemForCode(item, sees, sub.library, sub.state);
  const readToken = (item: Item): string =>
    (READ_KINDS as readonly string[]).includes(item.id) ? item.ref : item.id;
  const resolveOwnFirst = (lib: Library, ref: string) => {
    const own = lib.resolve(ref, pkg);
    return own.ok ? own : lib.resolve(ref);
  };
  /** Code may pass its answer on to the player: nothing secret goes into it. */
  const refusalText = (failure: EffectFailure): string => {
    const safe = publicEffectFailure(failure);
    return safe.code === "refused"
      ? (safe.reason ?? "change was refused")
      : failure.reason;
  };

  return {
    turn: sub.turn,
    signal,
    random(sides) {
      alive();
      if (!Number.isInteger(sides) || sides < 1)
        throw new Error("random(sides) requires a whole number of at least 1");
      return Math.min(sides, Math.max(1, Math.floor(env.random() * sides) + 1));
    },
    get(stateRef) {
      alive();
      const p = parseRef(stateRef);
      if (!p) return undefined;
      const base = p.package ? `${p.package}#${p.id}` : p.id;
      const pubOrOwn = restrictLibrary(
        sub.library,
        (i) => !i.secret || i.package === pkg,
      );
      const found = pubOrOwn.resolve(base, pkg, ["state"]);
      if (found.ok) {
        const st = sub.library.items.get(found.ref);
        if (st?.type !== "state") return undefined;
        if (!runtimeSeesSecretOrPublic(st, rt)) {
          throw new Error(
            `Runtime "${rt.ref}" cannot read secret state "${st.ref}"; add "${readToken(st)}" to "read"`,
          );
        }
        if (
          st.package !== pkg &&
          !rt.reads.refs.includes(st.ref) &&
          !rt.reads.kinds.includes("state")
        ) {
          throw new Error(
            `Runtime "${rt.ref}" is not allowed to read state "${st.ref}"; add "state" or "${st.ref}" to "read"`,
          );
        }
        const loc = locate(
          runtimeStateView(sub.library, st.ref, rt),
          stateRef,
          pkg,
          true,
        );
        if (!loc.ok || loc.key === "*") return undefined;
        const v = sub.read(loc.state, loc.key, loc.path);
        return v === undefined ? undefined : copyJson(v);
      }
      if (
        p.package !== undefined &&
        p.package !== pkg &&
        !rt.reads.kinds.includes("state")
      ) {
        throw new Error(
          `Runtime "${rt.ref}" is not allowed to read state "${base}"; add "state" or "${base}" to "read"`,
        );
      }
      return undefined;
    },
    change(req) {
      alive();
      const beforeLen = sub.events.length;
      const res = sub.change(actor, req);
      if (typeof res === "string") throw new Error(res);
      // Chain condition triggers immediately on each successful write inside this draft.
      if (sub.events.length > beforeLen) {
        runConditionTriggers(sub, env.random);
      }
      return copyJson(res.change.after);
    },
    item(ref) {
      alive();
      const res = resolveOwnFirst(sub.viewFor(actor), ref);
      if (res.ok) {
        // Read from sub.library because restrictLibrary strips `about` targets outside authLib.
        return present(sub.library.items.get(res.ref)!);
      }
      const pubOrOwn = restrictLibrary(
        sub.library,
        (i) => (!i.secret || i.package === pkg) && i.type !== "type",
      );
      const pRes = resolveOwnFirst(pubOrOwn, ref);
      if (pRes.ok) {
        const found = sub.library.items.get(pRes.ref)!;
        if (found.package === pkg && found.secret) {
          throw new Error(
            `Runtime "${rt.ref}" cannot read secret item "${found.ref}"; add "${readToken(found)}" to "read"`,
          );
        }
        const suggested =
          found.type === "other" && found.definedBy
            ? found.definedBy
            : (READ_KINDS as readonly string[]).includes(found.type)
              ? found.type
              : found.ref;
        const kindLabel = found.type === "other" ? found.typeName : found.type;
        throw new Error(
          `Runtime "${rt.ref}" is not allowed to read ${kindLabel} "${found.ref}"; add "${suggested}" to "read"`,
        );
      }
      if (!hasAnyItemRead) {
        throw new Error(
          `Runtime "${rt.ref}" has no "read" permission for items; add a kind, type, or item ref to "read"`,
        );
      }
      return undefined;
    },
    items(type) {
      alive();
      const trimmed = type.trim();
      if (ITEM_READ_KINDS.has(trimmed)) {
        if (!(rt.reads.kinds as readonly string[]).includes(trimmed)) {
          throw new Error(
            `Runtime "${rt.ref}" is not allowed to read "${trimmed}" items; add "${trimmed}" to "read"`,
          );
        }
        return [...sub.library.items.values()]
          .filter((i) => i.type === trimmed && runtimeCanSeeItem(i, rt))
          .map(present);
      }
      if (trimmed === "story") {
        throw new Error(
          `Runtime "${rt.ref}" cannot read "story" via items(); read "ctx.story" with "story" in "read"`,
        );
      }
      if (KERNEL_TYPES.includes(trimmed)) {
        throw new Error(
          `Runtime "${rt.ref}" is not allowed to read "${trimmed}" items`,
        );
      }
      const typeRef = matchReadableType(trimmed, rt);
      if (!typeRef) {
        throw new Error(
          `Runtime "${rt.ref}" is not allowed to read items of type "${trimmed}"; add "${trimmed}" to "read"`,
        );
      }
      return [...sub.library.items.values()]
        .filter(
          (i) =>
            i.type === "other" &&
            i.definedBy === typeRef &&
            runtimeCanSeeItem(i, rt),
        )
        .map(present);
    },
    held(who) {
      alive();
      if (!rt.reads.kinds.includes("thing")) {
        throw new Error(
          `Runtime "${rt.ref}" is not allowed to read held things; add "thing" to "read"`,
        );
      }
      if (typeof who !== "string") return [];
      const visibleHolders = restrictLibrary(
        sub.library,
        (i) => (i.type === "character" || i.type === "place") && sees(i),
      );
      const resolved = resolveRuntimeHolder(visibleHolders, who, pkg, {
        allowNone: false,
        players: sub.state.players,
      });
      if (!resolved.ok) return [];
      return presentHeldBy(resolved.ref, sees, sub.library, sub.state);
    },
    give(gives, why) {
      alive();
      if (!rt.writes.thing) {
        throw new Error(
          `Runtime "${rt.ref}" is not allowed to give things; add "thing" to "writes"`,
        );
      }
      const clean = toJson({ gives, why });
      if (!clean.ok) return `give ${clean.reason}`;
      const beforeLen = sub.events.length;
      const prepared = sub.prepareGive(actor, clean.value);
      if (typeof prepared === "string") return prepared;
      const res = sub.commitGive(actor, prepared);
      if ("lacking" in res)
        return refusalText({
          ok: false,
          code: "lacking",
          lacking: res.lacking,
          reason: res.reason,
          ...(res.publicReason ? { publicReason: true } : {}),
        });
      if ("checkRefused" in res) return res.reason;
      if (sub.events.length > beforeLen) {
        runConditionTriggers(sub, env.random);
      }
      return undefined;
    },
    apply(itemRef, fieldName) {
      alive();
      if (typeof itemRef !== "string" || !itemRef.trim())
        return "apply needs an item name";
      if (typeof fieldName !== "string" || !fieldName.trim())
        return "apply needs an effect field name";
      const field = fieldName.trim();
      // Own secrets are known here: an error to the author may name what to declare for them.
      const known = restrictLibrary(
        sub.library,
        (i) => (!i.secret || i.package === pkg) && i.type !== "type",
      );
      const res = resolveOwnFirst(known, itemRef);
      const item = res.ok ? sub.library.items.get(res.ref) : undefined;
      const type = item?.type === "other" ? item.definedBy : undefined;
      if (
        type ? !rt.writes.types.includes(type) : rt.writes.types.length === 0
      ) {
        const name = type?.startsWith(`${pkg}#`)
          ? type.slice(pkg.length + 1)
          : type;
        throw new Error(
          `Runtime "${rt.ref}" is not allowed to apply effects${type ? ` of type "${type}"` : ""}; add ${name ? `"${name}"` : "a type"} to "writes"`,
        );
      }
      if (!item) return `unknown item "${itemRef}"`;
      if (!sees(item)) {
        throw new Error(
          `Runtime "${rt.ref}" cannot access secret item "${item.ref}"; add "${readToken(item)}" to "read"`,
        );
      }
      if (item.type !== "other" || !type)
        return `"${itemRef}" has no effect field "${field}"`;
      const ran = runEffect(item, field, sub, {
        basis: { by: "runtime", runtime: rt.ref },
        onSuccess: () => runConditionTriggers(sub, env.random),
      });
      return ran.ok ? undefined : refusalText(ran);
    },
    create(item) {
      alive();
      return createFromRuntime({
        sub,
        rt,
        rawInput: item,
        random: env.random,
        language: env.language,
      });
    },
    async ask(request) {
      alive();
      if (!rt.asks) {
        throw new Error(
          `Runtime "${rt.ref}" is not allowed to call ctx.ask; add "asks" to the runtime`,
        );
      }
      const req = normalizeAskRequest(request);
      const spent = askCounts.get(rt.ref) ?? 0;
      if (spent >= rt.asks) {
        sub.problems.push({
          level: "notice",
          package: rt.package,
          item: rt.id,
          message: `Runtime "${rt.ref}" reached its per-turn asks limit (${rt.asks})`,
        });
        return null;
      }
      // Spend before sending the request so concurrent calls and rolled-back runs count.
      askCounts.set(rt.ref, spent + 1);
      waiting.add(req);
      const res = env.judge
        ? await askJudge({ model: env.judge, request: req, signal })
        : { answer: null };
      if (waiting.delete(req)) {
        outerDraft.push({
          type: "asked",
          runtime: rt.ref,
          question: req.question,
          answer: res.answer,
          ...(res.probability !== undefined
            ? { probability: res.probability }
            : {}),
        });
      }
      return res.answer;
    },
    get story(): RuntimeStory | undefined {
      alive();
      if (!rt.reads.kinds.includes("story")) {
        throw new Error(
          `Runtime "${rt.ref}" is not allowed to read story; add "story" to "read"`,
        );
      }
      const last = sub.state.stories.at(-1);
      if (!last) return undefined;
      const earlier = sub.state.stories.slice(0, -1).flatMap((s) => {
        const summary = sub.state.summaries.get(s.turn);
        return summary !== undefined ? [{ turn: s.turn, summary }] : [];
      });
      return {
        turn: last.turn,
        actions: last.actions.map((a) => ({
          ...(a.character !== undefined ? { character: a.character } : {}),
          text: a.text,
        })),
        text: last.text,
        earlier,
      };
    },
  };
}

function emitReturnMessages(sub: Draft, rt: Runtime, value: Json): void {
  if (!isRecord(value)) return;
  const notice = typeof value.notice === "string" ? value.notice.trim() : "";
  if (notice) {
    sub.push({
      type: "notice",
      from: rt.ref,
      text: notice.slice(0, MAX_NOTICE),
    });
  }
  const tell = typeof value.tell === "string" ? value.tell.trim() : "";
  if (tell) {
    sub.push({
      type: "tell",
      from: rt.ref,
      text: tell.slice(0, MAX_TELL),
      // Tells emitted before this turn's story (e.g. a `call` runtime) are delivered next turn.
      ...(hasStoryThisTurn(sub) ? {} : { nextTurn: true as const }),
    });
  }
}

/**
 * Forks draft, closes `ctx` as soon as the function returns (sync) or settles
 * (async), converts the return value, bounds execution (including return
 * conversion) with `AbortSignal` and wall-clock `codeMs`, emits `notice`/`tell`
 * inside the fork, and absorbs only on success.
 */
async function runRuntimeFn(
  draft: Draft,
  rt: Runtime,
  input: Readonly<Record<string, Json>>,
  env: RuntimeEnv,
  onSuccess?: (sub: Draft) => void,
): Promise<
  | { readonly value: Json }
  | { readonly failure: string; readonly timedOut: boolean }
> {
  if (env.signal?.aborted) return { failure: "timed out", timedOut: true };
  const fn = rt.fn as RuntimeFn;
  const sub = draft.fork();
  const timeout = AbortSignal.timeout(env.codeMs);
  const signal = env.signal ? AbortSignal.any([env.signal, timeout]) : timeout;
  let closed = false;
  const waiting = new Set<{ readonly question: string }>();
  const ctx = makeContext(draft, sub, rt, signal, () => closed, waiting, env);
  const startedAt = performance.now();

  const checkTimeout = () => {
    if (signal.aborted || performance.now() - startedAt > env.codeMs) {
      throw abortError("timed out");
    }
  };

  try {
    const callOut = fn(copyJson(input) as Readonly<Record<string, Json>>, ctx);
    let rawOut: unknown;
    // Not any thenable: reading a foreign `then` could run code while ctx is open.
    if (callOut instanceof Promise) {
      rawOut = await withSignal(
        callOut.finally(() => {
          closed = true;
        }),
        signal,
      );
    } else {
      closed = true;
      rawOut = callOut;
    }
    checkTimeout();
    const out = toJson(rawOut);
    if (!out.ok) throw new Error(`returned invalid data: ${out.reason}`);
    // Re-check elapsed time after `toJson` so slow getters on the return value count too.
    checkTimeout();
    emitReturnMessages(sub, rt, out.value);
    onSuccess?.(sub);
    draft.absorb(sub);
    return { value: out.value };
  } catch (err) {
    closed = true;
    draft.problems.push(...sub.problems);
    const timedOut =
      signal.aborted || performance.now() - startedAt > env.codeMs;
    return { failure: timedOut ? "timed out" : errorMessage(err), timedOut };
  } finally {
    // Nobody hears a later answer, but the question was asked and paid for: a replay counts it too.
    for (const { question } of waiting)
      draft.push({ type: "asked", runtime: rt.ref, question, answer: null });
    waiting.clear();
  }
}

/** Runs an `at: player` runtime for a panel button press onto `draft`; rolls back completely on failure. */
export async function runPlayerRuntime(
  draft: Draft,
  rt: Runtime,
  item: CodeItem,
  env: RuntimeEnv,
): Promise<{ readonly ok: boolean }> {
  const res = await runRuntimeFn(draft, rt, { item }, env);
  if ("failure" in res) {
    draft.problems.push({
      level: "error",
      package: rt.package,
      item: rt.id,
      message: `Player runtime "${rt.ref}" ${res.timedOut ? res.failure : `threw: ${res.failure}`}`,
    });
    return { ok: false };
  }
  return { ok: true };
}

export async function invokeCallRuntime(
  draft: Draft,
  runtime: Runtime,
  by: Actor,
  rawInput: unknown,
  env: RuntimeEnv,
): Promise<RuntimeCallOutcome> {
  const cleanIn = toJson(rawInput);
  if (!cleanIn.ok || !isRecord(cleanIn.value)) {
    return {
      error: cleanIn.ok ? "input must be a JSON object" : cleanIn.reason,
    };
  }
  const input = cleanIn.value;
  const bad = misfitFields(runtime.input, input);
  if (bad) return { error: bad };

  // Deduplicate from draft + log `call` records (no separate cache, so rolled-back calls never stick).
  const prior = (draft.state.callsByTurn.get(draft.turn) ?? []).find(
    (e) => e.runtime === runtime.ref && sameJson(e.input, input),
  );
  if (prior !== undefined) {
    return { output: copyJson(prior.output) };
  }

  const res = await runRuntimeFn(draft, runtime, input, env);
  if ("failure" in res) {
    draft.problems.push({
      level: "error",
      package: runtime.package,
      item: runtime.id,
      message: `Runtime "${runtime.ref}" ${res.timedOut ? res.failure : `threw: ${res.failure}`}`,
    });
    return {
      error: res.timedOut ? "the runtime timed out" : "the runtime failed",
    };
  }
  draft.push({
    type: "call",
    by,
    runtime: runtime.ref,
    input,
    output: res.value,
  });
  return { output: res.value };
}

/**
 * Orders active packages so depended-on packages (`needs`) come first, with
 * peers and mutual-dependency cycles ordered by package ID (`cmpRef`).
 */
function orderPackagesByNeeds(library: Library): string[] {
  const needs = new Map(library.packages.map((p) => [p.id, p.needs] as const));
  const reach = new Map<string, Set<string>>();
  for (const id of needs.keys()) {
    const seen = new Set<string>();
    const stack = [...(needs.get(id) ?? [])];
    while (stack.length > 0) {
      const dep = stack.pop()!;
      if (dep === id || seen.has(dep) || !needs.has(dep)) continue;
      seen.add(dep);
      stack.push(...(needs.get(dep) ?? []));
    }
    reach.set(id, seen);
  }
  const left = new Set([...needs.keys()].sort(cmpRef));
  const ordered: string[] = [];
  while (left.size > 0) {
    const next = [...left].find((id) =>
      [...reach.get(id)!].every(
        (dep) => !left.has(dep) || reach.get(dep)!.has(id),
      ),
    )!;
    left.delete(next);
    ordered.push(next);
  }
  return ordered;
}

/** Active `at: after` runtimes ordered by package dependencies, package ID, then authored order within each package. */
export function orderAfterRuntimes(library: Library): Runtime[] {
  const afters = [...library.runtimes.values()].filter(
    (rt) => rt.at === "after" && rt.fn !== undefined,
  );
  return orderPackagesByNeeds(library).flatMap((pkgId) =>
    afters.filter((rt) => rt.package === pkgId),
  );
}

/** Collects undelivered public step events eligible for `rt`, in chronological log order. */
function collectAfterEvents(
  draft: Draft,
  rt: Runtime,
): { readonly events: readonly AfterEvent[]; readonly stepRefs: string[] } {
  if (rt.reads.types.length === 0) return { events: [], stepRefs: [] };
  const delivered = draft.state.deliveredSteps.get(rt.ref);
  const sees = (it: Item) => runtimeSeesSecretOrPublic(it, rt);
  const events: AfterEvent[] = [];
  const stepRefs: string[] = [];

  for (const fired of draft.state.firedSteps) {
    if (delivered?.has(fired.step)) continue;
    const trig = draft.library.triggers.get(fired.step);
    if (!trig?.step) continue;
    const item = draft.library.items.get(trig.step.item);
    if (item?.type !== "other" || !item.definedBy || item.secret) continue;
    if (!rt.reads.types.includes(item.definedBy)) continue;
    // Only steps from stories written while `rt`'s package was active are delivered.
    const snap = draft.state.storyPackages.get(fired.storyTurn);
    if (!snap || !snap.use.some((p) => p.id === rt.package)) continue;
    events.push({
      item: presentItemForCode(item, sees, draft.library, draft.state),
      left: trig.step.count - trig.step.index,
    });
    stepRefs.push(fired.step);
  }
  return { events, stepRefs };
}

/**
 * Runs every active `at: after` runtime once per turn in dependency order.
 * Each runtime gets its own forked draft and its own independent timeout so
 * neither keeper timeouts nor sibling failures affect it.
 */
export async function runAfterRuntimes(
  draft: Draft,
  env: RuntimeEnv,
): Promise<void> {
  for (const rt of orderAfterRuntimes(draft.library)) {
    const { events, stepRefs } = collectAfterEvents(draft, rt);
    const res = await runRuntimeFn(
      draft,
      rt,
      { events: events as unknown as Json },
      env,
      stepRefs.length > 0
        ? (sub) => {
            sub.push({
              type: "delivered",
              runtime: rt.ref,
              steps: stepRefs,
            });
          }
        : undefined,
    );
    if ("failure" in res) {
      draft.problems.push({
        level: "error",
        package: rt.package,
        item: rt.id,
        message: `After runtime "${rt.ref}" ${res.timedOut ? res.failure : `threw: ${res.failure}`}`,
      });
    }
  }
}
