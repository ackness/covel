/** Working copy of one turn: `{ state, events, library }` updated only via `push(event)`. */
import { extendLibrary, locate, restrictLibrary } from "../items/index.js";
import { formatRef } from "../refs.js";
import type {
  Actor,
  AppliedChange,
  ChangeRequest,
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
  packageOf,
  readStateValue,
  traversePath,
  type GameState,
  type TriggerStatus,
} from "./fold.js";

export interface ChangeApplied {
  readonly change: AppliedChange;
  readonly note?: string;
}

export interface Draft {
  readonly turn: number;
  library: Library;
  state: GameState;
  readonly events: LogEvent[];
  readonly problems: Problem[];
  push(event: LogEvent): void;
  get(stateRef: string, view?: Library, from?: string): Json | undefined;
  getWhole(stateItem: StateItem, charRef?: string): Json;
  change(
    by: Actor,
    request: ChangeRequest,
    view?: Library,
  ): ChangeApplied | string;
  triggerStatus(triggerRef: string): TriggerStatus;
  fork(): Draft;
  absorb(child: Draft): void;
}

const DEFAULT_TRIGGER: TriggerStatus = { armed: true, firedEver: false };

export const ownerPackageOf = (by: Actor): string | undefined =>
  by.kind === "turnEnd"
    ? by.ref
    : by.kind === "ability" || by.kind === "trigger"
      ? packageOf(by.ref)
      : undefined;

/** Restricted library view for an actor: hidden items do not exist in it. */
export function libraryForActor(library: Library, by: Actor): Library {
  if (by.kind === "keeper")
    return restrictLibrary(
      library,
      (i) => !i.secret && (i.type !== "state" || !i.byCode),
    );
  if (by.kind === "ability" || by.kind === "turnEnd") {
    const pkg = ownerPackageOf(by);
    return restrictLibrary(library, (i) => !i.secret || i.package === pkg);
  }
  return library;
}

export const formatUnresolved = (
  res: { readonly reason: string; readonly hint?: string },
  withHint = true,
): string =>
  withHint && res.hint ? `${res.reason} (${res.hint})` : res.reason;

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
  baseLibrary: Library,
  initialState: GameState,
  turn = initialState.turn + 1,
): Draft {
  const startLib =
    initialState.created.size > 0
      ? extendLibrary(baseLibrary, [...initialState.created.values()])
      : baseLibrary;

  const draft: Draft = {
    turn,
    library: startLib,
    state: initialState,
    events: [],
    problems: [],

    push(event) {
      draft.state = apply(draft.state, event, turn);
      draft.events.push(event);
      if (event.type === "create")
        draft.library = extendLibrary(draft.library, [event.item]);
    },

    get(stateRef, view, from) {
      const loc = locate(view ?? draft.library, stateRef, from);
      if (!loc.ok || loc.key === "*") return undefined;
      const whole = readStateValue(loc.state, draft.state, loc.key);
      return loc.path.length === 0 ? whole : traversePath(whole, loc.path);
    },

    getWhole: (st, charRef) => readStateValue(st, draft.state, charRef),

    change(by, request, view) {
      const from = ownerPackageOf(by);
      const loc = locate(
        view ?? libraryForActor(draft.library, by),
        request.state,
        from,
      );
      if (!loc.ok) return formatUnresolved(loc, by.kind === "host");
      if (loc.key === "*")
        return `state "${loc.state.ref}" needs one character in [...], not "*"`;

      const { state: st, key, path } = loc;
      if (st.byCode && from !== st.package)
        return `state "${st.ref}" can only be changed by code or triggers of package "${st.package}"`;
      const why = request.why.trim();
      if (!why) return "a change must say why";
      const op = sanitizeOp(request);
      if (typeof op === "string") return op;

      const before = copyJson(readStateValue(st, draft.state, key));
      const applied = applyChange(st.spec, before, path, op);
      if (!applied.ok)
        return `${formatRef({ package: st.package, id: st.id, key, path })}: ${applied.reason}`;

      const after = copyJson(applied.value);
      const change: AppliedChange = {
        state: st.ref,
        key,
        path: [...path],
        before,
        after,
        why,
      };
      const guard = draft.library.guards.get(st.package);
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
    fork: () => createDraft(draft.library, draft.state, turn),
    absorb(child) {
      for (const e of child.events) draft.push(e);
      draft.problems.push(...child.problems);
    },
  };

  return draft;
}
