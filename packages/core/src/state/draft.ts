/** Working copy of one turn: `{ state, events }` updated only via `push(event)`. */
import { formatRef, parseRef } from "../refs.js";
import type {
  Actor,
  AppliedChange,
  ChangeRequest,
  Item,
  Json,
  Library,
  LogEvent,
  Problem,
  StateItem,
} from "../types.js";
import { applyChange, toJson } from "../values.js";
import {
  apply,
  copyJson,
  errorMessage,
  type GameState,
  type TriggerStatus,
} from "./fold.js";
import {
  aboutItemsOf,
  allItemsOf,
  getItemByRef,
  packageOf,
  parseAgentRef,
  readStateWholeValue,
  resolveItem,
  traversePath,
} from "./resolve.js";

export interface ChangeApplied {
  readonly change: AppliedChange;
  readonly note?: string;
}

export interface ResolvedTarget {
  readonly state: StateItem;
  readonly key?: string;
  readonly path: readonly string[];
}

export interface Draft {
  readonly library: Library;
  readonly turn: number;
  state: GameState;
  readonly events: LogEvent[];
  readonly problems: Problem[];

  push(event: LogEvent): void;
  get(
    stateRef: string,
    options?: {
      readonly from?: string;
      readonly lenient?: boolean;
      readonly isVisible?: (item: Item) => boolean;
    },
  ): Json | undefined;
  getWhole(stateItem: StateItem, charRef?: string): Json;
  resolveTarget(by: Actor, stateText: string): ResolvedTarget | string;
  change(by: Actor, request: ChangeRequest): ChangeApplied | string;
  triggerStatus(triggerRef: string): TriggerStatus;
  hasItem(ref: string): boolean;
  getItem(ref: string): Item | undefined;
  allItems(): Item[];
  about(ref: string): Item[];
  fork(): Draft;
  absorb(child: Draft): void;
}

const DEFAULT_TRIGGER: TriggerStatus = { armed: true, firedEver: false };

export function ownerPackageOf(by: Actor): string | undefined {
  if (by.kind === "turnEnd") return by.ref;
  return by.kind === "ability" || by.kind === "trigger"
    ? packageOf(by.ref)
    : undefined;
}

export function visibilityForActor(by: Actor): (item: Item) => boolean {
  if (by.kind === "keeper")
    return (i) => !i.secret && (i.type !== "state" || !i.byCode);
  if (by.kind === "ability" || by.kind === "turnEnd") {
    const pkg = ownerPackageOf(by);
    return (i) => !i.secret || i.package === pkg;
  }
  return () => true;
}

function formatResolutionError(
  kind: string,
  name: string,
  res: {
    readonly reason: "unknown" | "ambiguous";
    readonly candidates: readonly string[];
  },
): string {
  const list = res.candidates.join(", ");
  if (res.reason === "ambiguous")
    return list
      ? `ambiguous ${kind} "${name}"; use one of: ${list}`
      : `ambiguous ${kind} "${name}"`;
  return list
    ? `unknown ${kind} "${name}" (did you mean: ${list})`
    : `unknown ${kind} "${name}"`;
}

function sanitizeOp(
  req: ChangeRequest,
): Pick<ChangeRequest, "set" | "add" | "push" | "remove"> | string {
  const op: { set?: Json; add?: number; push?: Json; remove?: Json } = {
    add: req.add,
  };
  for (const field of ["set", "push", "remove"] as const) {
    if (req[field] === undefined) continue;
    const clean = toJson(req[field]);
    if (!clean.ok) return `${field} ${clean.reason}`;
    op[field] = clean.value;
  }
  return op;
}

export function createDraft(
  library: Library,
  initialState: GameState,
  turn = initialState.turn + 1,
): Draft {
  const draft: Draft = {
    library,
    turn,
    state: initialState,
    events: [],
    problems: [],

    push(event) {
      draft.state = apply(draft.state, event, turn);
      draft.events.push(event);
    },

    get(stateRef, options = {}) {
      const isVisible = options.isVisible ?? (() => true);
      const parsed = options.lenient
        ? parseAgentRef(stateRef)
        : parseRef(stateRef);
      if (!parsed) return undefined;
      const raw = parsed.package ? `${parsed.package}#${parsed.id}` : parsed.id;
      const lookup = {
        from: options.from,
        lenient: options.lenient,
        isVisible,
        includeCandidates: false,
      };
      const stRes = resolveItem(library, draft.state.created, raw, {
        ...lookup,
        expectedType: "state",
      });
      if (!stRes.ok) return undefined;
      const item = getItemByRef(library, draft.state.created, stRes.ref);
      if (!item || item.type !== "state" || !isVisible(item)) return undefined;

      let charRef: string | undefined;
      if (item.each === "character") {
        if (!parsed.key || parsed.key === "*") return undefined;
        const chRes = resolveItem(library, draft.state.created, parsed.key, {
          ...lookup,
          expectedType: "character",
        });
        if (!chRes.ok) return undefined;
        const ch = getItemByRef(library, draft.state.created, chRes.ref);
        if (!ch || ch.type !== "character" || !isVisible(ch)) return undefined;
        charRef = ch.ref;
      } else if (parsed.key) return undefined;

      const whole = draft.getWhole(item, charRef);
      return parsed.path.length === 0
        ? whole
        : traversePath(whole, parsed.path);
    },

    getWhole: (st, charRef) =>
      readStateWholeValue(
        st,
        draft.state.values,
        draft.state.eachValues,
        charRef,
      ),

    resolveTarget(by, stateText) {
      const lenient = by.kind === "host" || by.kind === "keeper";
      const from = ownerPackageOf(by);
      const isVisible = visibilityForActor(by);
      const lookup = {
        from,
        lenient,
        isVisible,
        includeCandidates: by.kind === "host",
      };
      const parsed = lenient ? parseAgentRef(stateText) : parseRef(stateText);
      if (!parsed) return `invalid state reference "${stateText}"`;

      const raw = parsed.package ? `${parsed.package}#${parsed.id}` : parsed.id;
      const stRes = resolveItem(library, draft.state.created, raw, {
        ...lookup,
        expectedType: "state",
      });
      if (!stRes.ok) return formatResolutionError("state", raw, stRes);
      const item = getItemByRef(library, draft.state.created, stRes.ref);
      if (!item || !isVisible(item)) return `unknown state "${raw}"`;
      if (item.type !== "state")
        return `"${item.ref}" is a ${item.type}, not a state`;

      let key: string | undefined;
      if (item.each === "character") {
        if (!parsed.key)
          return `state "${item.ref}" is per character; write ${item.ref}[character]`;
        if (parsed.key === "*")
          return `state "${item.ref}" needs one character in [...], not "*"`;
        const chRes = resolveItem(library, draft.state.created, parsed.key, {
          ...lookup,
          expectedType: "character",
        });
        if (!chRes.ok)
          return formatResolutionError("character", parsed.key, chRes);
        const ch = getItemByRef(library, draft.state.created, chRes.ref);
        if (!ch || !isVisible(ch)) return `unknown character "${parsed.key}"`;
        if (ch.type !== "character")
          return `"${ch.ref}" is a ${ch.type}, not a character`;
        key = ch.ref;
      } else if (parsed.key) {
        return `state "${item.ref}" is not per character; remove [${parsed.key}]`;
      }

      return { state: item, key, path: parsed.path };
    },

    change(by, request) {
      const target = draft.resolveTarget(by, request.state);
      if (typeof target === "string") return target;
      const { state: st, key, path } = target;
      if (st.byCode && ownerPackageOf(by) !== st.package)
        return `state "${st.ref}" can only be changed by code or triggers of package "${st.package}"`;
      const why = request.why.trim();
      if (!why) return "a change must say why";
      const op = sanitizeOp(request);
      if (typeof op === "string") return op;

      const before = copyJson(draft.getWhole(st, key));
      const applied = applyChange(st.spec, before, path, op);
      if (!applied.ok) {
        return `${formatRef({ package: st.package, id: st.id, key, path })}: ${applied.reason}`;
      }
      const after = copyJson(applied.value);
      const change: AppliedChange = {
        state: st.ref,
        key,
        path: [...path],
        before,
        after,
        why,
      };

      const guard = library.guards.get(st.package);
      if (guard) {
        try {
          const refusal = guard({
            ...change,
            path: [...path],
            before: copyJson(before),
            after: copyJson(after),
          });
          if (refusal) return refusal;
        } catch (err) {
          draft.problems.push({
            level: "error",
            package: st.package,
            item: st.ref,
            message: `Guard for package "${st.package}" threw on "${st.ref}": ${errorMessage(err)}`,
          });
          return `guard for "${st.ref}" failed`;
        }
      }

      draft.push({ type: "change", by, change });
      return { change, note: applied.note };
    },

    triggerStatus: (ref) => draft.state.triggers.get(ref) ?? DEFAULT_TRIGGER,
    hasItem: (ref) => library.items.has(ref) || draft.state.created.has(ref),
    getItem: (ref) => getItemByRef(library, draft.state.created, ref),
    allItems: () => allItemsOf(library, draft.state.created),
    about: (ref) => aboutItemsOf(library, draft.state.created, ref),
    fork: () => createDraft(library, draft.state, turn),
    absorb(child) {
      for (const e of child.events) draft.push(e);
      draft.problems.push(...child.problems);
    },
  };

  return draft;
}
