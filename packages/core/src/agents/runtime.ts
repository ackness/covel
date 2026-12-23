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
  holdersOf,
  placeOf,
  readStateValue,
  runtimeCanSeeItem,
  runtimeSeesSecretOrPublic,
  runtimeStateView,
  type Draft,
  type GameState,
} from "../state/index.js";
import { hasStoryThisTurn, runConditionTriggers } from "../triggers/index.js";
import {
  PLAYER,
  READ_KINDS,
  type Actor,
  type CodeItem,
  type FieldSpecs,
  type Item,
  type Json,
  type Library,
  type Runtime,
  type RuntimeContext,
  type RuntimeFn,
  type RuntimeStory,
  type ValueSpec,
} from "../types.js";
import { isRecord, misfitFields, sameJson, toJson } from "../values.js";
import { abortError, withSignal } from "./budget.js";

const MAX_NOTICE = 300;
const MAX_TELL = 1_000;
const ITEM_READ_KINDS = new Set<string>(
  READ_KINDS.filter((k) => k !== "story"),
);

export interface RuntimeEnv {
  readonly random: () => number;
  readonly signal?: AbortSignal;
  readonly codeMs: number;
}

export type RuntimeCallOutcome =
  { readonly output: Json } | { readonly error: string };

function specConstraints(spec: ValueSpec): Record<string, Json> {
  const out: Record<string, Json> = {};
  if (spec.kind === "number") {
    if (spec.min !== undefined) out.min = spec.min;
    if (spec.max !== undefined) out.max = spec.max;
  } else if (spec.kind === "text") {
    if (spec.options !== undefined) out.options = [...spec.options];
  } else if (spec.kind === "list") {
    if (spec.max !== undefined) out.max = spec.max;
  } else if (spec.kind === "record" && spec.fields !== undefined) {
    out.fields = fieldSpecsToYaml(spec.fields);
  }
  return out;
}

function fieldSpecsToYaml(fields: FieldSpecs): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const [name, f] of Object.entries(fields)) {
    const extra = specConstraints(f.spec);
    if (f.optional) extra.optional = true;
    out[name] =
      Object.keys(extra).length > 0
        ? { kind: f.spec.kind, ...extra }
        : f.spec.kind;
  }
  return out;
}

/** Projects an item into the YAML-shaped copy exposed to runtime code (kernel fields win on collision). */
function presentItemForCode(
  item: Item,
  rt: Runtime,
  fullLib: Library,
  state: GameState,
): CodeItem {
  const isVisible = (ref: string): boolean => {
    const it = fullLib.items.get(ref);
    return it !== undefined && runtimeSeesSecretOrPublic(it, rt);
  };

  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(item.data)) {
    out[k] = copyJson(v);
  }

  out.ref = item.ref;
  out.id = item.id;
  out.type = item.type === "other" ? item.typeName : item.type;
  out.name = item.name;
  out.text = item.text;
  if (item.secret) out.secret = true;
  else delete out.secret;
  if (item.about !== undefined && isVisible(item.about)) {
    out.about = item.about;
  } else {
    delete out.about;
  }
  if (item.keys.length > 0) out.keys = [...item.keys];
  else delete out.keys;

  switch (item.type) {
    case "note":
      if (item.always) out.always = true;
      else delete out.always;
      break;
    case "character": {
      if (item.playable) out.playable = true;
      else delete out.playable;
      const at = placeOf(item.ref, fullLib, state);
      if (at !== undefined && isVisible(at)) out.at = at;
      else delete out.at;
      break;
    }
    case "thing": {
      if (item.byOwner) out.by = "owner";
      else delete out.by;
      const stock: Record<string, number> = {};
      for (const { holder, count } of holdersOf(item, fullLib, state)) {
        if (holder === PLAYER || isVisible(holder)) stock[holder] = count;
      }
      out.stock = stock;
      break;
    }
    case "state": {
      out.kind = item.spec.kind;
      Object.assign(out, specConstraints(item.spec));
      if (item.each) out.each = item.each;
      else delete out.each;
      if (item.rule !== undefined) out.rule = item.rule;
      else delete out.rule;
      if (item.byOwner) out.by = "owner";
      else delete out.by;
      if (item.each === "character") {
        const vals: Record<string, Json> = {};
        for (const ch of fullLib.items.values()) {
          if (ch.type !== "character" || !isVisible(ch.ref)) continue;
          vals[ch.ref] = copyJson(readStateValue(item, state, ch.ref));
        }
        out.value = vals;
      } else {
        out.value = copyJson(readStateValue(item, state));
      }
      break;
    }
    case "playbook":
      out.summary = item.summary;
      break;
  }

  return out as CodeItem;
}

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
  sub: Draft,
  rt: Runtime,
  signal: AbortSignal,
  closed: () => boolean,
  env: RuntimeEnv,
): RuntimeContext {
  const pkg = rt.package;
  const actor: Actor = { kind: "runtime", ref: rt.ref };
  const hasAnyItemRead =
    rt.reads.kinds.some((k) => k !== "story") ||
    rt.reads.types.length > 0 ||
    rt.reads.refs.length > 0;

  const alive = () => {
    if (closed() || signal.aborted)
      throw new Error("RuntimeContext is no longer active");
  };
  const present = (item: Item): CodeItem =>
    presentItemForCode(item, rt, sub.library, sub.state);
  const readToken = (item: Item): string =>
    (READ_KINDS as readonly string[]).includes(item.id) ? item.ref : item.id;
  const resolveOwnFirst = (lib: Library, ref: string) => {
    const own = lib.resolve(ref, pkg);
    return own.ok ? own : lib.resolve(ref);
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
  const ctx = makeContext(sub, rt, signal, () => closed, env);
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
    draft.absorb(sub);
    return { value: out.value };
  } catch (err) {
    closed = true;
    draft.problems.push(...sub.problems);
    const timedOut =
      signal.aborted || performance.now() - startedAt > env.codeMs;
    return { failure: timedOut ? "timed out" : errorMessage(err), timedOut };
  }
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

/**
 * Runs every active `at: after` runtime once per turn in dependency order.
 * Each runtime gets its own forked draft and its own independent timeout so
 * neither keeper timeouts nor sibling failures affect it.
 */
export async function runAfterRuntimes(
  draft: Draft,
  random: () => number,
  codeMs: number,
): Promise<void> {
  for (const rt of orderAfterRuntimes(draft.library)) {
    const res = await runRuntimeFn(draft, rt, {}, { random, codeMs });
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
