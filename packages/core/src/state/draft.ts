/** Working copy of one turn: `{ state, events, library, problems }` updated only via `push(event)`. */
import { extendLibrary, locate, restrictLibrary } from "../items/index.js";
import { formatRef } from "../refs.js";
import type {
  Actor,
  AppliedChange,
  ChangeRequest,
  GuardedChange,
  Json,
  Library,
  LogEvent,
  Problem,
  StateItem,
} from "../types.js";
import { applyChange, isRecord, sameJson, toJson } from "../values.js";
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

const DEFAULT_TRIGGER: TriggerStatus = { armed: true, firedEver: false };

export const ownerPackageOf = (by: Actor): string | undefined =>
  by.kind === "turnEnd"
    ? by.ref
    : by.kind === "ability" || by.kind === "trigger"
      ? packageOf(by.ref)
      : undefined;

/** Base library extended with any items created during play. */
export const libraryWithCreated = (
  library: Library,
  state: GameState,
): Library =>
  state.created.size > 0
    ? extendLibrary(library, [...state.created.values()])
    : library;

/** The single place that decides which library items an actor can see. */
export function libraryForActor(library: Library, by: Actor): Library {
  if (by.kind === "keeper")
    return restrictLibrary(
      library,
      (i) => !i.secret && (i.type !== "state" || !i.byCode),
    );
  if (isCode(by)) {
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

const isCode = (by: Actor) => by.kind === "ability" || by.kind === "turnEnd";

const OPS = ["set", "add", "push", "remove"] as const;

function parseOp(
  raw: Readonly<Record<string, unknown>>,
): Pick<ChangeRequest, "set" | "add" | "push" | "remove"> | string {
  const present = OPS.filter(
    (k) => Object.hasOwn(raw, k) && raw[k] !== undefined,
  );
  if (present.length !== 1)
    return "needs exactly one of set, add, push, remove";
  const kind = present[0]!;
  if (kind === "add") {
    return typeof raw.add === "number" && Number.isFinite(raw.add)
      ? { add: raw.add }
      : "add needs a number";
  }
  const clean = toJson(raw[kind]);
  return clean.ok ? { [kind]: clean.value } : `${kind} ${clean.reason}`;
}

export class Draft {
  readonly turn: number;
  library: Library;
  state: GameState;
  readonly events: LogEvent[] = [];
  readonly problems: Problem[] = [];

  constructor(baseLibrary: Library, state: GameState, turn = state.turn + 1) {
    this.turn = turn;
    this.state = state;
    this.library = libraryWithCreated(baseLibrary, state);
  }

  push(event: LogEvent): void {
    this.state = apply(this.state, event, this.turn);
    this.events.push(event);
    if (event.type === "create") {
      this.library = extendLibrary(this.library, [event.item]);
    }
  }

  viewFor(by: Actor): Library {
    return libraryForActor(this.library, by);
  }

  /** The state that `by` means, among those it can see. */
  private locate(by: Actor, name: string) {
    return locate(this.viewFor(by), name, ownerPackageOf(by), isCode(by));
  }

  /** Reads a state value through `by`'s visibility and package scope. */
  value(by: Actor, stateRef: string): Json | undefined {
    const loc = this.locate(by, stateRef);
    return !loc.ok || loc.key === "*"
      ? undefined
      : this.read(loc.state, loc.key, loc.path);
  }

  read(st: StateItem, charRef?: string): Json;
  read(
    st: StateItem,
    charRef: string | undefined,
    path: readonly string[],
  ): Json | undefined;
  read(
    st: StateItem,
    charRef?: string,
    path: readonly string[] = [],
  ): Json | undefined {
    return traversePath(readStateValue(st, this.state, charRef), path);
  }

  change(by: Actor, request: unknown): ChangeApplied | string {
    let raw: unknown = request;
    if (isCode(by)) {
      const clean = toJson(raw);
      if (!clean.ok) return `change ${clean.reason}`;
      raw = clean.value;
    }
    if (!isRecord(raw)) return "change must be an object";
    if (typeof raw.state !== "string") return "change needs a state name";
    if (typeof raw.why !== "string") return "a change must say why";

    const from = ownerPackageOf(by);
    const loc = this.locate(by, raw.state);
    if (!loc.ok) return formatUnresolved(loc, by.kind === "host");
    if (loc.key === "*")
      return `state "${loc.state.ref}" needs one character in [...], not "*"`;

    const { state: st, key, path } = loc;
    if (st.byCode && from !== st.package)
      return `state "${st.ref}" can only be changed by code or triggers of package "${st.package}"`;
    const why = raw.why.trim();
    if (!why && by.kind !== "trigger") return "a change must say why";
    const op = parseOp(raw);
    if (typeof op === "string") return op;

    const before = readStateValue(st, this.state, key);
    const applied = applyChange(st.spec, before, path, op);
    if (!applied.ok) {
      return `${formatRef({ package: st.package, id: st.id, key, path })}: ${applied.reason}`;
    }

    const change: AppliedChange = {
      state: st.ref,
      key,
      path: [...path],
      before,
      after: applied.value,
      why,
    };
    if (sameJson(before, applied.value))
      return { change, note: applied.note ?? "no change" };

    const guard = this.library.guards.get(st.package);
    if (guard) {
      const keyVisible =
        key !== undefined &&
        this.viewFor({ kind: "turnEnd", ref: st.package }).items.has(key);
      const guarded: GuardedChange = {
        state: st.ref,
        ...(keyVisible ? { key } : {}),
        path: [...path],
        before: copyJson(before),
        after: copyJson(applied.value),
      };
      let refusal: unknown;
      try {
        // Call without a receiver; copy once at the code border.
        refusal = guard(guarded);
      } catch (err) {
        this.problems.push({
          level: "error",
          package: st.package,
          item: st.ref,
          message: `Guard for package "${st.package}" threw on "${st.ref}": ${errorMessage(err)}`,
        });
        return `guard for "${st.ref}" failed`;
      }
      if (refusal !== undefined) {
        if (typeof refusal === "string") {
          return refusal.trim() || `guard for "${st.ref}" refused the change`;
        }
        // An async guard answers too late; its rejection must not go unhandled.
        Promise.resolve(refusal).catch(() => {});
        this.problems.push({
          level: "error",
          package: st.package,
          item: st.ref,
          message: `Guard for package "${st.package}" returned a non-string value on "${st.ref}"`,
        });
        return `guard for "${st.ref}" failed`;
      }
    }

    this.push({ type: "change", by, change });
    return { change, note: applied.note };
  }

  triggerStatus(ref: string): TriggerStatus {
    return this.state.triggers.get(ref) ?? DEFAULT_TRIGGER;
  }

  fork(): Draft {
    return new Draft(this.library, this.state, this.turn);
  }

  absorb(child: Draft): void {
    for (const e of child.events) this.push(e);
    this.problems.push(...child.problems);
  }
}
