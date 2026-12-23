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
  PLAYER,
  type Actor,
  type AppliedChange,
  type ChangeRequest,
  type CheckedGive,
  type Give,
  type GiveCheckFn,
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
  type ThingItem,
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
  canonicalHolder,
  findGiveShortfalls,
  formatGiveShortfalls,
  libraryInPlay,
  placeOf,
  type GiveShortfall,
} from "./things.js";
import { presentHeldBy } from "./present.js";

/** All that anybody is told when the reason involves something secret. */
const REFUSED = "change was refused";

export interface ChangeApplied {
  readonly change: AppliedChange;
  readonly note?: string;
}

export type ChangeResult =
  | ChangeApplied
  | {
      readonly refused: true;
      readonly reason: string;
      /** True when refused specifically by an `at: check` runtime. */
      readonly byCheck: boolean;
    };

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
  /** True only when everything and everybody in the whole exchange was public before it. */
  readonly publicReason: boolean;
}

export interface GiveCheckRefusal {
  readonly checkRefused: true;
  readonly reason: string;
  /** True only when a check explicitly returned a non-empty string and all affected people are public. */
  readonly publicReason: boolean;
}

export type CommitGiveResult =
  GiveApplied | GiveShortfallRefusal | GiveCheckRefusal;

type SyncCheckOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly publicReason: boolean;
    };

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

/**
 * Checks a runtime's write scope for `rawState` and returns the state view for
 * `locate()` / `resolveAction()`. Unmentioned own secrets stay hidden from
 * agents (matching nonexistent names) while recording an author notice.
 */
export function runtimeWriteStateView(
  draft: Draft,
  rt: Runtime | undefined,
  from: string,
  byRef: string,
  rawState: string,
):
  | { readonly ok: true; readonly view: Library }
  | { readonly ok: false; readonly reason: string } {
  const p = parseRef(rawState);
  if (!p) return { ok: false, reason: `invalid state reference "${rawState}"` };
  if (p.package !== undefined && p.package !== from) {
    return {
      ok: false,
      reason: `runtime "${byRef}" cannot write state "${p.package}#${p.id}" of another package; "writes" only allows states of "${from}"`,
    };
  }
  const targetRef = `${from}#${p.id}`;
  const own = draft.library.items.get(targetRef);
  const visible = !own || !rt?.agent || runtimeSeesSecretOrPublic(own, rt);
  if (own?.type === "state" && (!rt || !rt.writes.states.includes(targetRef))) {
    const writeToken = p.id === "thing" ? targetRef : p.id;
    const msg = `runtime "${byRef}" is not allowed to write state "${targetRef}"; add "${writeToken}" to "writes"`;
    if (visible) return { ok: false, reason: msg };
    if (rt) {
      draft.problems.push({
        level: "notice",
        package: rt.package,
        item: rt.id,
        message: msg,
      });
    }
  }
  return {
    ok: true,
    view: runtimeStateView(draft.library, visible ? targetRef : "", rt),
  };
}

/** Restricted view for `ctx.give` and dynamic effect `give`: own + public things, visible holders. */
function runtimeGiveView(library: Library, rt: Runtime | undefined): Library {
  if (!rt) return restrictLibrary(library, () => false);
  return restrictLibrary(
    library,
    (i) =>
      (i.type === "thing" &&
        (!i.secret || (rt.agent === undefined && i.package === rt.package))) ||
      ((i.type === "character" || i.type === "place") &&
        runtimeSeesSecretOrPublic(i, rt)),
  );
}

/** Resolves a holder for runtime code: own package first, else any visible package. */
export function resolveRuntimeHolder(
  lib: Library,
  name: string,
  fromPkg: string,
  opts: { readonly allowNone: boolean; readonly players: readonly string[] },
) {
  const own = resolveHolder(lib, name, { from: fromPkg, ...opts });
  if (own.ok) return own;
  const trimmed = name.trim();
  if (trimmed === PLAYER || trimmed === NONE) return own;
  return resolveHolder(lib, name, opts);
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

  /** Runs one synchronous `at: check` function, recording author problems and redacting private targets. */
  private runSyncCheck(
    chk: Runtime,
    targetLabel: string,
    publicTarget: boolean,
    invoke: () => unknown,
  ): SyncCheckOutcome {
    const failedMsg = publicTarget
      ? `check for "${targetLabel}" failed`
      : REFUSED;
    let refusal: unknown;
    try {
      refusal = invoke();
    } catch (err) {
      this.problems.push({
        level: "error",
        package: chk.package,
        item: chk.id,
        message: `Check "${chk.ref}" threw on "${targetLabel}": ${errorMessage(err)}`,
      });
      return { ok: false, reason: failedMsg, publicReason: false };
    }
    if (refusal === undefined) return { ok: true };
    if (typeof refusal === "string" && refusal.trim().length > 0) {
      return {
        ok: false,
        reason: publicTarget ? refusal.trim() : REFUSED,
        publicReason: publicTarget,
      };
    }
    // An async check answers too late; its rejection must not go unhandled.
    Promise.resolve(refusal).catch(() => {});
    this.problems.push({
      level: "error",
      package: chk.package,
      item: chk.id,
      message:
        typeof refusal === "string"
          ? `Check "${chk.ref}" returned an empty string on "${targetLabel}"`
          : `Check "${chk.ref}" returned a non-string value on "${targetLabel}"`,
    });
    return { ok: false, reason: failedMsg, publicReason: false };
  }

  change(
    by: Actor,
    request: unknown,
    libraryBefore?: Library,
  ): ChangeApplied | string {
    const res = this.changeWithOutcome(by, request, libraryBefore);
    return "refused" in res ? res.reason : res;
  }

  /**
   * Like `change`, but distinguishes `at: check` refusals from input/rule errors.
   * `libraryBefore` is the one before the group of actions this one belongs to: what
   * was secret then stays secret for checks, since a refusal takes the reveal back.
   */
  changeWithOutcome(
    by: Actor,
    request: unknown,
    libraryBefore: Library = this.library,
  ): ChangeResult {
    const fail = (reason: string, byCheck = false): ChangeResult => ({
      refused: true,
      reason,
      byCheck,
    });
    let raw: unknown = request;
    if (isCode(by)) {
      const clean = toJson(raw);
      if (!clean.ok) return fail(`change ${clean.reason}`);
      raw = clean.value;
    }
    if (!isRecord(raw)) return fail("change must be an object");
    if (typeof raw.state !== "string") return fail("change needs a state name");
    if (typeof raw.why !== "string") return fail("a change must say why");

    const from = actorPackageOf(by, this.library);
    let loc;
    if (by.kind === "runtime") {
      const checked = runtimeWriteStateView(
        this,
        this.library.runtimes.get(by.ref),
        from!,
        by.ref,
        raw.state,
      );
      if (!checked.ok) return fail(checked.reason);
      loc = locate(checked.view, raw.state, from, true);
    } else {
      loc = this.locate(by, raw.state);
    }
    if (!loc.ok) return fail(formatUnresolved(loc, by.kind === "host"));
    if (loc.key === "*")
      return fail(
        `state "${loc.state.ref}" needs one character in [...], not "*"`,
      );

    const { state: st, key, path } = loc;
    if (by.kind === "trigger" && st.secret && from !== st.package)
      return fail("target is not available");
    if (
      st.byOwner &&
      from !== st.package &&
      !(
        by.kind === "trigger" &&
        !st.secret &&
        triggerCanWritePackage(from, st.package, this.library)
      )
    )
      return fail(
        `state "${st.ref}" is locked (by: owner) and can only be changed by code or triggers of package "${st.package}"`,
      );
    const why = raw.why.trim();
    if (!why && by.kind !== "trigger") return fail("a change must say why");
    const op = parseOp(raw);
    if (typeof op === "string") return fail(op);

    const before = readStateValue(st, this.state, key);
    const applied = applyChange(st.spec, before, path, op);
    if (!applied.ok) {
      return fail(
        `${formatRef({ package: st.package, id: st.id, key, path })}: ${applied.reason}`,
      );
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
    const keyItem =
      key !== undefined ? libraryBefore.items.get(key) : undefined;
    const keyVisible =
      keyItem !== undefined &&
      (!keyItem.secret || keyItem.package === st.package);
    // Refusal text is only exposed when both the state and the affected character are public.
    const publicTarget =
      !libraryBefore.items.get(st.ref)?.secret && !(keyItem?.secret ?? false);
    for (const chk of checks) {
      const guarded: GuardedChange = {
        state: st.ref,
        ...(keyVisible ? { key } : {}),
        path: [...path],
        before: copyJson(before),
        after: copyJson(applied.value),
      };
      const outcome = this.runSyncCheck(chk, st.ref, publicTarget, () => {
        // Call without a receiver; copy once at the code border.
        const fn = chk.fn as StateCheckFn;
        return fn(guarded);
      });
      if (!outcome.ok) return fail(outcome.reason, true);
    }

    this.push({ type: "change", by, change });
    return { change, note: applied.note };
  }

  prepareGive(
    by: Actor,
    request: unknown,
    view?: Library,
  ): PreparedGive | string {
    if (
      by.kind !== "host" &&
      by.kind !== "keeper" &&
      by.kind !== "trigger" &&
      by.kind !== "runtime"
    )
      return "not allowed to give things";
    const rt =
      by.kind === "runtime" ? this.library.runtimes.get(by.ref) : undefined;
    if (by.kind === "runtime" && (!rt || !rt.writes.thing))
      return `runtime "${by.ref}" is not allowed to give things; add "thing" to "writes"`;
    if (!isRecord(request)) return "give must be an object";
    if (!Array.isArray(request.gives) || request.gives.length === 0)
      return "give requires a non-empty gives list";
    const why = typeof request.why === "string" ? request.why.trim() : "";
    if (!why && by.kind !== "trigger") return "give must say why";

    const lib =
      view ??
      (by.kind === "runtime"
        ? runtimeGiveView(this.library, rt)
        : this.viewFor(by));
    const fromPkg = actorPackageOf(by, this.library);
    const withHint = by.kind === "host";
    const resolved: Give[] = [];

    const resolveThing = (name: string) => {
      const own = lib.resolve(name, fromPkg, ["thing"]);
      return own.ok || by.kind !== "runtime"
        ? own
        : lib.resolve(name, undefined, ["thing"]);
    };
    const resolveEnd = (name: string) =>
      by.kind === "runtime" && fromPkg
        ? resolveRuntimeHolder(lib, name, fromPkg, {
            allowNone: true,
            players: this.state.players,
          })
        : resolveHolder(lib, name, {
            from: fromPkg,
            allowNone: true,
            players: this.state.players,
          });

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

      const tRes = resolveThing(entry.thing);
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
      if (thing.byOwner) {
        if (by.kind === "runtime" && rt?.agent !== undefined) {
          return `thing "${thing.ref}" is locked (by: owner); agent runtimes can only use unlocked things`;
        }
        if (
          fromPkg !== thing.package &&
          !(
            by.kind === "trigger" &&
            !thing.secret &&
            triggerCanWritePackage(fromPkg, thing.package, this.library)
          )
        ) {
          return `thing "${thing.ref}" is locked (by: owner) and can only be given by package "${thing.package}"`;
        }
      }

      const fRes = resolveEnd(entry.from);
      if (!fRes.ok) return formatUnresolved(fRes, withHint);
      if (fRes.ref === NONE) {
        if (by.kind === "host")
          return 'host cannot give from "none"; use the create tool to make a new thing';
        if (by.kind === "keeper") return 'keeper cannot give from "none"';
        if (by.kind === "runtime" && thing.package !== fromPkg)
          return `runtime "${by.ref}" cannot give "${thing.ref}" from "none"; "from: none" is only allowed for things of package "${fromPkg}"`;
      }

      const toRes = resolveEnd(entry.to);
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

  /** `libraryBefore`: see `changeWithOutcome`. */
  commitGive(
    by: Actor,
    prepared: PreparedGive,
    libraryBefore: Library = this.library,
  ): CommitGiveResult {
    const gives = prepared.gives.filter((g) => g.from !== g.to);
    const deltas = netGiveDeltas(gives);
    if (deltas.size === 0) return { gives, note: "no change" };
    const lacking = findGiveShortfalls(deltas, this.library, this.state);
    if (lacking.length > 0) {
      const isKnown = (ref: string) => {
        const h = canonicalHolder(ref, this.state);
        return (
          h === PLAYER ||
          h === NONE ||
          libraryBefore.items.get(h)?.secret === false
        );
      };
      const publicReason = gives.every((g) =>
        [g.thing, g.from, g.to].every(isKnown),
      );
      return {
        lacking,
        // What a rule was refused for is told in the story; only the host's own try may name secrets.
        reason:
          publicReason || by.kind === "host"
            ? formatGiveShortfalls(lacking, this.library)!
            : REFUSED,
        publicReason,
      };
    }

    const checks = [...this.library.runtimes.values()]
      .filter((r) => r.at === "check" && r.on === "give" && r.fn !== undefined)
      .sort((a, b) => cmpRef(a.ref, b.ref));
    if (checks.length > 0) {
      const seenPeople = new Set<string>();
      const affectedPeople: Holder[] = [];
      for (const byHolder of deltas.values()) {
        for (const rawHolder of byHolder.keys()) {
          const holder = canonicalHolder(rawHolder, this.state);
          if (seenPeople.has(holder)) continue;
          if (
            holder === PLAYER ||
            this.library.items.get(holder)?.type === "character"
          ) {
            seenPeople.add(holder);
            affectedPeople.push(holder);
          }
        }
      }
      affectedPeople.sort((a, b) =>
        a === b ? 0 : a === PLAYER ? -1 : b === PLAYER ? 1 : cmpRef(a, b),
      );

      if (affectedPeople.length > 0) {
        // Things secret before this transfer stay excluded from both sides.
        const publicOnly = (item: Item) => !item.secret;
        const isPublic = (h: Holder) =>
          h === PLAYER || libraryBefore.items.get(h)?.secret !== true;
        const afterState = apply(
          this.state,
          { type: "give", by, gives, why: "" },
          this.turn,
        );
        const allPeoplePublic = affectedPeople.every(isPublic);
        const snapshots: readonly CheckedGive[] = affectedPeople.map((h) => ({
          ...(isPublic(h) ? { who: h } : {}),
          before: presentHeldBy(h, publicOnly, libraryBefore, this.state),
          after: presentHeldBy(h, publicOnly, libraryBefore, afterState),
        }));

        for (const chk of checks) {
          for (const snap of snapshots) {
            const input = structuredClone(snap);
            const outcome = this.runSyncCheck(
              chk,
              "give",
              allPeoplePublic,
              () => {
                // Call without a receiver; every check sees an isolated copy.
                const fn = chk.fn as GiveCheckFn;
                return fn(input);
              },
            );
            if (!outcome.ok) {
              return {
                checkRefused: true,
                reason: outcome.reason,
                publicReason: outcome.publicReason,
              };
            }
          }
        }
      }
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
    return "lacking" in res || "checkRefused" in res ? res.reason : res;
  }

  /**
   * Atomically creates a `thing` with empty initial `stock` and distributes all
   * initial shares as one `give` batch through `on: give` checks. If any check
   * refuses, nothing is written to this draft and the item's ID stays free.
   */
  createThingWithStock(
    by: Actor,
    item: ThingItem,
    stock: readonly (readonly [Holder, number])[],
  ):
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly reason: string;
        readonly byCheck?: boolean;
      } {
    const emptyThing: ThingItem = { ...item, stock: {} };
    if (stock.length === 0) {
      this.push({ type: "create", by, item: emptyThing });
      return { ok: true };
    }
    const sub = this.fork();
    sub.push({ type: "create", by, item: emptyThing });
    const gives: Give[] = stock.map(([to, count]) => ({
      thing: emptyThing.ref,
      from: NONE,
      to,
      count,
    }));
    const res = sub.commitGive(by, {
      gives,
      why: emptyThing.name || emptyThing.id,
    });
    if ("lacking" in res || "checkRefused" in res) {
      this.problems.push(...sub.problems);
      return {
        ok: false,
        reason: res.reason,
        ...("checkRefused" in res ? { byCheck: true } : {}),
      };
    }
    this.absorb(sub);
    return { ok: true };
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
