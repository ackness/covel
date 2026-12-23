/** Working copy of one turn: `{ state, events, library, problems }` updated only via `push(event)`. */
import {
  locate,
  resolveHolder,
  resolvePlace,
  restrictLibrary,
  unresolved,
} from "../items/index.js";
import { formatRef, parseRef } from "../refs.js";
import {
  NONE,
  type Actor,
  type AppliedChange,
  type ChangeRequest,
  type Give,
  type GuardedChange,
  type Holder,
  type Item,
  type Json,
  type Library,
  type LogEvent,
  type Problem,
  type Runtime,
  type StateCheckFn,
  type StateItem,
  type TriggerItem,
} from "../types.js";
import {
  applyChange,
  isRecord,
  MAX_THING_COUNT,
  sameJson,
  toJson,
} from "../values.js";
import {
  apply,
  cmpRef,
  copyJson,
  errorMessage,
  netGiveDeltas,
  packageOf,
  readStateValue,
  traversePath,
  triggerStatusFor,
  type GameState,
  type TriggerStatus,
} from "./fold.js";
import {
  findGiveShortfalls,
  formatGiveShortfalls,
  libraryInPlay,
  placeOf,
  type GiveShortfall,
} from "./things.js";

export interface ChangeApplied {
  readonly change: AppliedChange;
  readonly note?: string;
}

export interface PreparedGive {
  readonly gives: readonly Give[];
  readonly why: string;
}

export interface GiveApplied {
  readonly gives: readonly Give[];
  readonly note?: string;
}

export interface GiveShortfallRefusal {
  readonly lacking: readonly GiveShortfall[];
  readonly reason: string;
}

export interface PreparedMove {
  readonly who: Holder;
  readonly to: string;
}

export interface MoveApplied {
  readonly who: Holder;
  readonly to: string;
  readonly note?: string;
}

const DEFAULT_TRIGGER: TriggerStatus = { armed: true, firedEver: false };

export const ownerPackageOf = (by: Actor): string | undefined =>
  by.kind === "runtime" || by.kind === "trigger"
    ? packageOf(by.ref)
    : undefined;

/**
 * Resolves the acting package for permission checks. Replaced triggers keep
 * the world's ref for bookkeeping while carrying the extension's `.package`.
 */
const actorPackageOf = (by: Actor, library: Library): string | undefined =>
  by.kind === "trigger"
    ? (library.triggers.get(by.ref)?.package ?? packageOf(by.ref))
    : ownerPackageOf(by);

/** True when a plugin trigger/effect may write public locked items of `targetPkg`. */
function triggerCanWritePackage(
  fromPkg: string | undefined,
  targetPkg: string,
  library: Library,
): boolean {
  if (!fromPkg) return false;
  if (fromPkg === targetPkg) return true;
  const info = library.packages.find((p) => p.id === fromPkg);
  return info?.kind === "plugin" && info.needs.includes(targetPkg);
}

/** True when `item` is public or an own secret explicitly named in `read` or `writes`. */
export function runtimeSeesSecretOrPublic(item: Item, rt: Runtime): boolean {
  return (
    !item.secret ||
    (item.package === rt.package &&
      (rt.reads.refs.includes(item.ref) || rt.writes.states.includes(item.ref)))
  );
}

/** Restricted view exposing one target state plus characters visible to `rt`. */
export function runtimeStateView(
  library: Library,
  stateRef: string,
  rt: Runtime | undefined,
): Library {
  return restrictLibrary(
    library,
    (i) =>
      i.ref === stateRef ||
      (i.type === "character" &&
        (rt ? runtimeSeesSecretOrPublic(i, rt) : !i.secret)),
  );
}

/** True when `item` is within `rt`'s declared read scope. */
export function runtimeCanSeeItem(item: Item, rt: Runtime): boolean {
  if (
    item.type === "trigger" ||
    item.type === "view" ||
    item.type === "runtime" ||
    item.type === "type" ||
    !runtimeSeesSecretOrPublic(item, rt)
  ) {
    return false;
  }
  if (item.type === "state" && item.package === rt.package) return true;
  if (rt.reads.refs.includes(item.ref)) return true;
  if (
    item.type !== "other" &&
    item.type !== "playbook" &&
    (rt.reads.kinds as readonly string[]).includes(item.type)
  ) {
    return true;
  }
  return (
    item.type === "other" &&
    item.definedBy !== undefined &&
    rt.reads.types.includes(item.definedBy)
  );
}

/** The single place that decides which library items an actor can see. */
export function libraryForActor(library: Library, by: Actor): Library {
  if (by.kind === "keeper")
    return restrictLibrary(
      library,
      (i) =>
        !i.secret &&
        (i.type !== "state" || !i.byOwner) &&
        (i.type !== "thing" || !i.byOwner),
    );
  if (by.kind === "runtime") {
    const rt = library.runtimes.get(by.ref);
    if (!rt) return restrictLibrary(library, () => false);
    return restrictLibrary(library, (i) => runtimeCanSeeItem(i, rt));
  }
  // Trigger references were already verified against package scope at build time;
  // byOwner lock checks stay on Draft.change / prepareGive.
  return library;
}

export const formatUnresolved = (
  res: { readonly reason: string; readonly hint?: string },
  withHint = true,
): string =>
  withHint && res.hint ? `${res.reason} (${res.hint})` : res.reason;

const isCode = (by: Actor) => by.kind === "runtime";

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
    this.library = libraryInPlay(baseLibrary, state);
  }

  push(event: LogEvent): void {
    this.state = apply(this.state, event, this.turn);
    this.events.push(event);
    if (
      event.type === "create" ||
      event.type === "give" ||
      event.type === "player" ||
      event.type === "reveal"
    ) {
      this.library = libraryInPlay(this.library, this.state);
    }
  }

  viewFor(by: Actor): Library {
    return libraryForActor(this.library, by);
  }

  /** The state that `by` means, among those it can see. */
  private locate(by: Actor, name: string) {
    return locate(
      this.viewFor(by),
      name,
      actorPackageOf(by, this.library),
      isCode(by),
    );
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

    const from = actorPackageOf(by, this.library);
    let loc;
    if (by.kind === "runtime") {
      const p = parseRef(raw.state);
      if (!p) return `invalid state reference "${raw.state}"`;
      if (p.package !== undefined && p.package !== from) {
        return `runtime "${by.ref}" cannot write state "${p.package}#${p.id}" of another package; "writes" only allows states of "${from}"`;
      }
      const rt = this.library.runtimes.get(by.ref);
      const targetRef = `${from}#${p.id}`;
      const own = this.library.items.get(targetRef);
      if (
        own?.type === "state" &&
        (!rt || !rt.writes.states.includes(targetRef))
      ) {
        const writeToken = p.id === "thing" ? targetRef : p.id;
        return `runtime "${by.ref}" is not allowed to write state "${targetRef}"; add "${writeToken}" to "writes"`;
      }
      loc = locate(
        runtimeStateView(this.library, targetRef, rt),
        raw.state,
        from,
        true,
      );
    } else {
      loc = this.locate(by, raw.state);
    }
    if (!loc.ok) return formatUnresolved(loc, by.kind === "host");
    if (loc.key === "*")
      return `state "${loc.state.ref}" needs one character in [...], not "*"`;

    const { state: st, key, path } = loc;
    if (by.kind === "trigger" && st.secret && from !== st.package)
      return "target is not available";
    if (
      st.byOwner &&
      from !== st.package &&
      !(
        by.kind === "trigger" &&
        !st.secret &&
        triggerCanWritePackage(from, st.package, this.library)
      )
    )
      return `state "${st.ref}" is locked (by: owner) and can only be changed by code or triggers of package "${st.package}"`;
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

    const checks = [...this.library.runtimes.values()]
      .filter((r) => r.at === "check" && r.on === st.ref && r.fn !== undefined)
      .sort((a, b) => cmpRef(a.ref, b.ref));
    const keyItem = key !== undefined ? this.library.items.get(key) : undefined;
    const keyVisible =
      keyItem !== undefined &&
      (!keyItem.secret || keyItem.package === st.package);
    // Refusal text is only exposed when both the state and the affected character are public.
    const publicTarget = !st.secret && !(keyItem?.secret ?? false);
    const failedMsg = publicTarget
      ? `check for "${st.ref}" failed`
      : "change was refused";
    for (const chk of checks) {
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
        const fn = chk.fn as StateCheckFn;
        refusal = fn(guarded);
      } catch (err) {
        this.problems.push({
          level: "error",
          package: chk.package,
          item: chk.id,
          message: `Check "${chk.ref}" threw on "${st.ref}": ${errorMessage(err)}`,
        });
        return failedMsg;
      }
      if (refusal !== undefined) {
        if (typeof refusal === "string" && refusal.trim().length > 0) {
          return publicTarget ? refusal.trim() : "change was refused";
        }
        // An async check answers too late; its rejection must not go unhandled.
        Promise.resolve(refusal).catch(() => {});
        this.problems.push({
          level: "error",
          package: chk.package,
          item: chk.id,
          message:
            typeof refusal === "string"
              ? `Check "${chk.ref}" returned an empty string on "${st.ref}"`
              : `Check "${chk.ref}" returned a non-string value on "${st.ref}"`,
        });
        return failedMsg;
      }
    }

    this.push({ type: "change", by, change });
    return { change, note: applied.note };
  }

  prepareGive(
    by: Actor,
    request: unknown,
    view?: Library,
  ): PreparedGive | string {
    if (by.kind !== "host" && by.kind !== "keeper" && by.kind !== "trigger")
      return "not allowed to give things";
    if (!isRecord(request)) return "give must be an object";
    if (!Array.isArray(request.gives) || request.gives.length === 0)
      return "give requires a non-empty gives list";
    const why = typeof request.why === "string" ? request.why.trim() : "";
    if (!why && by.kind !== "trigger") return "give must say why";

    const lib = view ?? this.viewFor(by);
    const fromPkg = actorPackageOf(by, this.library);
    const withHint = by.kind === "host";
    const resolved: Give[] = [];

    for (const entry of request.gives) {
      if (!isRecord(entry)) return "each give entry must be an object";
      if (typeof entry.thing !== "string") return "give needs a thing name";
      if (typeof entry.from !== "string") return 'give needs "from"';
      if (typeof entry.to !== "string") return 'give needs "to"';
      const count = entry.count === undefined ? 1 : entry.count;
      if (
        typeof count !== "number" ||
        !Number.isInteger(count) ||
        count < 1 ||
        count > MAX_THING_COUNT
      )
        return `give count must be a whole number between 1 and ${MAX_THING_COUNT}`;

      const tRes = lib.resolve(entry.thing, fromPkg, ["thing"]);
      if (!tRes.ok)
        return formatUnresolved(
          unresolved("thing", entry.thing, tRes),
          withHint,
        );
      const thing = lib.items.get(tRes.ref)!;
      if (thing.type !== "thing")
        return `"${entry.thing}" is a ${thing.type}, not a thing`;
      if (by.kind === "trigger" && thing.secret && fromPkg !== thing.package)
        return "target is not available";
      if (
        thing.byOwner &&
        fromPkg !== thing.package &&
        !(
          by.kind === "trigger" &&
          !thing.secret &&
          triggerCanWritePackage(fromPkg, thing.package, this.library)
        )
      )
        return `thing "${thing.ref}" is locked (by: owner) and can only be given by package "${thing.package}"`;

      const fRes = resolveHolder(lib, entry.from, {
        from: fromPkg,
        allowNone: true,
        players: this.state.players,
      });
      if (!fRes.ok) return formatUnresolved(fRes, withHint);
      if (fRes.ref === NONE) {
        if (by.kind === "host")
          return 'host cannot give from "none"; use the create tool to make a new thing';
        if (by.kind === "keeper") return 'keeper cannot give from "none"';
      }

      const toRes = resolveHolder(lib, entry.to, {
        from: fromPkg,
        allowNone: true,
        players: this.state.players,
      });
      if (!toRes.ok) return formatUnresolved(toRes, withHint);
      if (fRes.ref === NONE && toRes.ref === NONE)
        return '"from" and "to" cannot both be "none"';

      resolved.push({
        thing: thing.ref,
        from: fRes.ref,
        to: toRes.ref,
        count,
      });
    }
    return { gives: resolved, why };
  }

  commitGive(
    by: Actor,
    prepared: PreparedGive,
  ): GiveApplied | GiveShortfallRefusal {
    const gives = prepared.gives.filter((g) => g.from !== g.to);
    const deltas = netGiveDeltas(gives);
    if (deltas.size === 0) return { gives, note: "no change" };
    const lacking = findGiveShortfalls(deltas, this.library, this.state);
    if (lacking.length > 0) {
      return {
        lacking,
        reason: formatGiveShortfalls(lacking, this.library)!,
      };
    }

    // The reason was given for all lines, so it may tell of one that is not kept.
    const why = gives.length === prepared.gives.length ? prepared.why : "";
    this.push({ type: "give", by, gives, why });
    return { gives };
  }

  give(by: Actor, request: unknown): GiveApplied | string {
    const prepared = this.prepareGive(by, request);
    if (typeof prepared === "string") return prepared;
    const res = this.commitGive(by, prepared);
    return "lacking" in res ? res.reason : res;
  }

  prepareMove(
    by: Actor,
    request: unknown,
    view?: Library,
  ): PreparedMove | string {
    if (by.kind !== "host" && by.kind !== "keeper")
      return "not allowed to move characters";
    if (!isRecord(request)) return "move must be an object";
    if (typeof request.who !== "string") return 'move needs "who"';
    if (typeof request.to !== "string") return 'move needs "to"';

    const lib = view ?? this.viewFor(by);
    const withHint = by.kind === "host";
    const whoRes = resolveHolder(lib, request.who, {
      places: false,
      players: this.state.players,
    });
    if (!whoRes.ok) return formatUnresolved(whoRes, withHint);

    const toRes = resolvePlace(lib, request.to, { allowNone: true });
    if (!toRes.ok) return formatUnresolved(toRes, withHint);
    return { who: whoRes.ref, to: toRes.ref };
  }

  commitMove(by: Actor, prepared: PreparedMove): MoveApplied {
    const current = placeOf(prepared.who, this.library, this.state);
    if (
      current === prepared.to ||
      (current === undefined && prepared.to === NONE)
    )
      return { who: prepared.who, to: prepared.to, note: "no change" };

    this.push({ type: "move", by, who: prepared.who, to: prepared.to });
    return { who: prepared.who, to: prepared.to };
  }

  move(by: Actor, request: unknown): MoveApplied | string {
    const prepared = this.prepareMove(by, request);
    return typeof prepared === "string"
      ? prepared
      : this.commitMove(by, prepared);
  }

  triggerStatus(ref: string): TriggerStatus {
    return this.state.triggers.get(ref) ?? DEFAULT_TRIGGER;
  }

  triggerStatusFor(trigger: TriggerItem): TriggerStatus {
    return triggerStatusFor(this.state, trigger);
  }

  fork(): Draft {
    return new Draft(this.library, this.state, this.turn);
  }

  absorb(child: Draft): void {
    for (const e of child.events) this.push(e);
    this.problems.push(...child.problems);
  }
}
