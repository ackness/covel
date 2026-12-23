/** Single log reducer (`apply`), `foldLog`, and small value/path helpers. */
import {
  MINE,
  NONE,
  PLAYER,
  type Actor,
  type Addition,
  type AppliedChange,
  type EventBasis,
  type Give,
  type Holder,
  type Item,
  type Json,
  type LogEntry,
  type LogEvent,
  type PlayerAction,
  type StateItem,
  type StoryPackage,
  type TriggerItem,
} from "../types.js";
import { isRecord, toJson } from "../values.js";

export interface StoryTurn {
  readonly turn: number;
  readonly actions: readonly PlayerAction[];
  readonly text: string;
  readonly choices: readonly string[];
}
export type HandledStatus = "fired" | "missed" | "refused" | "held" | "dropped";

export interface TriggerHandled {
  readonly turn: number;
  readonly status: HandledStatus;
  readonly outcome?: number;
  /** True when recorded after this turn's story (so the next turn narrates it). */
  readonly late?: boolean;
  /** Earlier story turn in which it happened, when confirmed for an earlier turn. */
  readonly storyTurn?: number;
  /** True when settled by confirming an event from an earlier turn's story. */
  readonly fromEarlierTurn?: boolean;
}

export interface HeldTrigger {
  readonly outcome?: number;
  readonly basis?: EventBasis;
  readonly turn: number;
}

/** Per-record bookkeeping for `armed`, `handled`, and `held`. */
export interface TriggerRecord {
  readonly armed: boolean;
  /** Turn and outcome of the last handling (never set by `unsure` or `reset`). */
  readonly handled?: TriggerHandled;
  readonly held?: HeldTrigger;
}

export interface TriggerStatus {
  readonly armed: boolean;
  readonly firedEver: boolean;
  /** Turn and outcome of the last handling (never set by `unsure` or `reset`). */
  readonly handled?: TriggerHandled;
  readonly held?: HeldTrigger;
  /**
   * Separate per-package records for replacement triggers that do not share
   * the original rule's condition (own `when`, `event`, or `every-turn`).
   */
  readonly byPackage?: ReadonlyMap<string, TriggerRecord>;
}
export interface Ending {
  readonly turn: number;
  readonly text: string;
}
export interface Notice {
  readonly turn: number;
  readonly text: string;
}
export interface RecordedChange {
  readonly by: Actor;
  readonly change: AppliedChange;
  /** True when recorded after this turn's story. */
  readonly late?: boolean;
}
export interface RecordedGive {
  readonly by: Actor;
  readonly gives: readonly Give[];
  readonly why: string;
  /** True when recorded after this turn's story. */
  readonly late?: boolean;
}
export interface RecordedMove {
  readonly by: Actor;
  readonly who: Holder;
  readonly to: string;
}
export interface RecordedCall {
  readonly runtime: string;
  readonly input: Json;
  readonly output: Json;
}
/** One fired item-step trigger recorded in chronological order with the story turn it happened in. */
export interface FiredStep {
  readonly step: string;
  readonly storyTurn: number;
}
/** One private entry in an `acts` character's memory, in chronological log order. */
export type CharacterMemoryEntry =
  | { readonly kind: "told"; readonly turn: number; readonly text: string }
  | {
      readonly kind: "heard";
      readonly turn: number;
      readonly from: string;
      readonly text: string;
    }
  | { readonly kind: "said"; readonly turn: number; readonly text: string };

/** Active package configuration at a point in the log, with cumulative brought entities. */
export interface PackagesSnapshot {
  readonly use: readonly StoryPackage[];
  readonly agreed: Readonly<Record<string, readonly string[]>>;
  readonly replacing: Readonly<Record<string, string>>;
  readonly brought: ReadonlyMap<string, Item>;
  readonly mine: readonly Addition[];
}

export interface GameState {
  readonly turn: number;
  readonly seq: number;
  readonly values: ReadonlyMap<string, Json>;
  readonly eachValues: ReadonlyMap<string, ReadonlyMap<string, Json>>;
  /** Net count deltas relative to opening stock: thingRef -> (holder -> delta). */
  readonly thingDeltas: ReadonlyMap<string, ReadonlyMap<string, number>>;
  /** Things that appeared in any give event with PLAYER on either end. */
  readonly playerTouchedThings: ReadonlySet<string>;
  /** Latest moved place per holder (PLAYER or character ref): placeRef | NONE. */
  readonly places: ReadonlyMap<string, string>;
  readonly created: ReadonlyMap<string, Item>;
  /** Actor that created each session item (reused from `create.by`). */
  readonly createdBy: ReadonlyMap<string, Actor>;
  /** Turn in which each of them was made. */
  readonly createdIn: ReadonlyMap<string, number>;
  readonly players: readonly string[];
  readonly plan?: string;
  readonly triggers: ReadonlyMap<string, TriggerStatus>;
  /** Events since the last story that the host has not yet narrated. */
  readonly pendingForHost: readonly LogEvent[];
  /** `tell` events emitted before this turn's story (e.g. `call` runtimes) waiting for next turn. */
  readonly pendingForNextTurn: readonly LogEvent[];
  /** Thing refs first transferred to PLAYER by a trigger since the last story. */
  readonly pendingFirstForPlayer: ReadonlySet<string>;
  /** Item refs permanently revealed via `reveal`, in reveal order. */
  readonly revealed: readonly string[];
  readonly ending?: Ending;
  readonly notices: readonly Notice[];
  readonly stories: readonly StoryTurn[];
  /** Latest `packages` snapshot in the log. */
  readonly packages?: PackagesSnapshot;
  /** `packages` snapshot in effect right before each turn's story event. */
  readonly storyPackages: ReadonlyMap<number, PackagesSnapshot>;
  /** Highest `Addition.n` ever committed in this timeline (resets on undo). */
  readonly maxMineN: number;
  /** Every item/trigger ID ever used by `MINE` in this timeline (including removed additions; resets on undo). */
  readonly usedMineIds: ReadonlySet<string>;
  /** Active `MINE` additions committed since the last story, shown to the host on the next turn only. */
  readonly pendingMineAdditions: readonly Addition[];
  readonly summaries: ReadonlyMap<number, string>;
  readonly unkeptTurns: readonly number[];
  /** Unkept turns whose `settled` skipped rules because rule-bearing packages were missing. */
  readonly summaryOnlyTurns: ReadonlyMap<number, readonly string[]>;
  readonly unsettledTurn?: number;
  readonly changesByTurn: ReadonlyMap<number, readonly RecordedChange[]>;
  readonly givesByTurn: ReadonlyMap<number, readonly RecordedGive[]>;
  readonly movesByTurn: ReadonlyMap<number, readonly RecordedMove[]>;
  readonly callsByTurn: ReadonlyMap<number, readonly RecordedCall[]>;
  /** Number of `asked` judge calls per turn and runtime ref. */
  readonly asksByTurn: ReadonlyMap<number, ReadonlyMap<string, number>>;
  readonly recentRuntimes: readonly string[];
  /** Item-step triggers that have fired in chronological log order. */
  readonly firedSteps: readonly FiredStep[];
  /** Step trigger refs already delivered to each `at: after` runtime. */
  readonly deliveredSteps: ReadonlyMap<string, ReadonlySet<string>>;
  /** Per-character private log of rule tells, heard player speech, and own replies. */
  readonly characterMemory: ReadonlyMap<
    string,
    readonly CharacterMemoryEntry[]
  >;
}

export const EMPTY_STATE: GameState = {
  turn: 0,
  seq: 0,
  values: new Map(),
  eachValues: new Map(),
  thingDeltas: new Map(),
  playerTouchedThings: new Set(),
  places: new Map(),
  created: new Map(),
  createdBy: new Map(),
  createdIn: new Map(),
  players: [],
  triggers: new Map(),
  pendingForHost: [],
  pendingForNextTurn: [],
  pendingFirstForPlayer: new Set(),
  revealed: [],
  notices: [],
  stories: [],
  storyPackages: new Map(),
  maxMineN: 0,
  usedMineIds: new Set(),
  pendingMineAdditions: [],
  summaries: new Map(),
  unkeptTurns: [],
  summaryOnlyTurns: new Map(),
  changesByTurn: new Map(),
  givesByTurn: new Map(),
  movesByTurn: new Map(),
  callsByTurn: new Map(),
  asksByTurn: new Map(),
  recentRuntimes: [],
  firedSteps: [],
  deliveredSteps: new Map(),
  characterMemory: new Map(),
};

/** Code-point comparison so ref/trigger ordering never varies across locales. */
export const cmpRef = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

export const copyJson = (value: Json): Json => {
  const r = toJson(value);
  return r.ok ? r.value : null;
};

export const copyItem = <T extends Item>(item: T): T => structuredClone(item);

/** Formats any thrown value without ever throwing itself. */
export function errorMessage(err: unknown): string {
  try {
    if (err instanceof Error && typeof err.message === "string")
      return err.message;
    return String(err);
  } catch {
    return "unknown error";
  }
}

export const packageOf = (ref: string): string | undefined => {
  const i = ref.indexOf("#");
  return i > 0 ? ref.slice(0, i) : undefined;
};

/** True when two record paths touch the same or nested fields. */
export function pathsOverlap(
  a: readonly string[],
  b: readonly string[],
): boolean {
  for (let i = 0; i < Math.min(a.length, b.length); i++)
    if (a[i] !== b[i]) return false;
  return true;
}

export function traversePath(
  value: Json,
  path: readonly string[],
): Json | undefined {
  let cur: Json = value;
  for (const part of path) {
    if (!isRecord(cur) || !Object.hasOwn(cur, part)) return undefined;
    cur = cur[part]!;
  }
  return cur;
}

export function readStateValue(
  st: StateItem,
  state: GameState,
  charRef?: string,
): Json {
  if (st.each === "character") {
    const perChar = charRef ? state.eachValues.get(st.ref) : undefined;
    return charRef && perChar?.has(charRef)
      ? perChar.get(charRef)!
      : st.initial;
  }
  return state.values.has(st.ref) ? state.values.get(st.ref)! : st.initial;
}

const pushMap = <K, V>(m: ReadonlyMap<K, readonly V[]>, k: K, v: V) =>
  new Map(m).set(k, [...(m.get(k) ?? []), v]);

type TriggerRecordTarget = Pick<
  TriggerItem,
  | "ref"
  | "package"
  | "when"
  | "whenPackage"
  | "event"
  | "each"
  | "repeat"
  | "forbid"
>;

/**
 * True when `trigger` shares the original rule's `armed` / `handled` / `held`
 * record: either it is the original rule, or a replacement condition trigger
 * that inherited the original rule's `when`.
 */
export function triggerSharesRecord(trigger: TriggerRecordTarget): boolean {
  const refPkg = packageOf(trigger.ref);
  if (refPkg === undefined || trigger.package === refPkg) return true;
  return (
    trigger.when !== undefined &&
    trigger.whenPackage === refPkg &&
    trigger.event === undefined &&
    trigger.each === undefined &&
    trigger.repeat !== "every-turn" &&
    trigger.forbid === undefined
  );
}

/**
 * Effective status (`armed`, `handled`, `held`) for `trigger`, reading either
 * the shared record or `trigger.package`'s separate record while always
 * sharing `firedEver` across `trigger.ref`.
 */
export function triggerStatusFor(
  state: GameState,
  trigger: TriggerRecordTarget,
): TriggerStatus {
  const top = state.triggers.get(trigger.ref) ?? DEFAULT_TRIGGER_STATUS;
  if (triggerSharesRecord(trigger)) return top;
  const rec = top.byPackage?.get(trigger.package);
  return {
    armed: rec ? rec.armed : true,
    firedEver: top.firedEver,
    ...(rec?.handled !== undefined ? { handled: rec.handled } : {}),
    ...(rec?.held !== undefined ? { held: rec.held } : {}),
  };
}

/** Story turn in which a fired trigger happened, accounting for earlier-turn confirmation. */
export const firedStoryTurn = (status: TriggerStatus): number | undefined =>
  status.handled?.status === "fired"
    ? (status.handled.storyTurn ?? status.handled.turn)
    : undefined;

/** True when an actor is kernel-driven (trigger/effect or plugin runtime). */
export const isAutoActor = (by: Actor): boolean =>
  by.kind === "trigger" || by.kind === "runtime";

/** True for the basis of an effect: events of the story come from the host, a judge or a condition. */
export const isEffectBasis = (basis: EventBasis | undefined): boolean =>
  basis?.by === "player" || basis?.by === "trigger" || basis?.by === "runtime";

/** What triggers or runtimes handed over after the story of `turn`: the next story tells it. */
export const lateTriggerGives = (
  state: GameState,
  turn: number,
): readonly Give[] =>
  (state.givesByTurn.get(turn) ?? [])
    .filter((r) => isAutoActor(r.by) && r.late)
    .flatMap((r) => r.gives);

/** Net non-zero deltas per (thing, holder) for one exchange, skipping NONE. */
export function netGiveDeltas(
  gives: readonly Give[],
): Map<string, Map<string, number>> {
  const batch = new Map<string, Map<string, number>>();
  const bump = (thing: string, holder: string, delta: number) => {
    if (holder === NONE) return;
    let byHolder = batch.get(thing);
    if (!byHolder) {
      byHolder = new Map();
      batch.set(thing, byHolder);
    }
    const next = (byHolder.get(holder) ?? 0) + delta;
    if (next === 0) byHolder.delete(holder);
    else byHolder.set(holder, next);
  };
  for (const g of gives) {
    bump(g.thing, g.from, -g.count);
    bump(g.thing, g.to, g.count);
  }
  for (const [thing, byHolder] of batch) {
    if (byHolder.size === 0) batch.delete(thing);
  }
  return batch;
}

const union = (a: readonly string[], b: readonly string[]): string[] => [
  ...new Set([...a, ...b]),
];

const DEFAULT_TRIGGER_RECORD: TriggerRecord = { armed: true };
const DEFAULT_TRIGGER_STATUS: TriggerStatus = { armed: true, firedEver: false };
const STEP_TRIGGER_RE = /^.+#[^.[\]]+\.[^.[\]]+\.\d+$/;

/** Applies one log event, returning the next immutable GameState. */
export function apply(
  state: GameState,
  event: LogEvent,
  turn: number,
  seq = state.seq,
): GameState {
  const nextTurn = Math.max(state.turn, turn);
  const afterStory = state.stories.some((s) => s.turn === turn);
  const base: GameState = {
    ...state,
    turn: nextTurn,
    seq: Math.max(state.seq, seq),
  };

  switch (event.type) {
    case "change": {
      const { change } = event;
      const changesByTurn = pushMap(state.changesByTurn, turn, {
        by: event.by,
        change,
        ...(afterStory ? { late: true } : {}),
      });
      if (change.key !== undefined) {
        const eachValues = new Map(state.eachValues).set(
          change.state,
          new Map(state.eachValues.get(change.state)).set(
            change.key,
            change.after,
          ),
        );
        return { ...base, eachValues, changesByTurn };
      }
      return {
        ...base,
        values: new Map(state.values).set(change.state, change.after),
        changesByTurn,
      };
    }
    case "give": {
      const thingDeltas = new Map(state.thingDeltas);
      for (const [thing, byHolder] of netGiveDeltas(event.gives)) {
        const next = new Map(thingDeltas.get(thing));
        for (const [holder, delta] of byHolder)
          next.set(holder, (next.get(holder) ?? 0) + delta);
        thingDeltas.set(thing, next);
      }
      const notifyHost =
        event.by.kind === "trigger" ||
        (event.by.kind === "runtime" && afterStory);
      const playerTouchedThings = new Set(state.playerTouchedThings);
      const pendingFirstForPlayer = notifyHost
        ? new Set(state.pendingFirstForPlayer)
        : state.pendingFirstForPlayer;
      for (const g of event.gives) {
        if (
          notifyHost &&
          g.to === PLAYER &&
          !state.playerTouchedThings.has(g.thing) &&
          !state.revealed.includes(g.thing)
        ) {
          (pendingFirstForPlayer as Set<string>).add(g.thing);
        }
        if (g.from === PLAYER || g.to === PLAYER)
          playerTouchedThings.add(g.thing);
      }
      return {
        ...base,
        thingDeltas,
        playerTouchedThings,
        pendingForHost: notifyHost
          ? [...state.pendingForHost, event]
          : state.pendingForHost,
        pendingFirstForPlayer,
        givesByTurn: pushMap(state.givesByTurn, turn, {
          by: event.by,
          gives: event.gives,
          why: event.why,
          ...(afterStory ? { late: true } : {}),
        }),
      };
    }
    case "move":
      return {
        ...base,
        places: new Map(state.places).set(event.who, event.to),
        movesByTurn: pushMap(state.movesByTurn, turn, {
          by: event.by,
          who: event.who,
          to: event.to,
        }),
      };
    case "player":
      return { ...base, players: union(state.players, [event.character]) };
    case "create":
      return {
        ...base,
        created: new Map(state.created).set(event.item.ref, event.item),
        createdBy: new Map(state.createdBy).set(event.item.ref, event.by),
        createdIn: new Map(state.createdIn).set(event.item.ref, turn),
      };
    case "call":
      return {
        ...base,
        // Only direct host calls influence which call tools the host sees first next turn.
        recentRuntimes:
          event.by.kind === "host"
            ? [
                event.runtime,
                ...state.recentRuntimes.filter((r) => r !== event.runtime),
              ]
            : state.recentRuntimes,
        callsByTurn: pushMap(state.callsByTurn, turn, {
          runtime: event.runtime,
          input: event.input,
          output: event.output,
        }),
      };
    case "delivered": {
      const next = new Set(state.deliveredSteps.get(event.runtime));
      for (const step of event.steps) next.add(step);
      return {
        ...base,
        deliveredSteps: new Map(state.deliveredSteps).set(event.runtime, next),
      };
    }
    case "asked": {
      const perTurn = new Map(state.asksByTurn.get(turn));
      perTurn.set(event.runtime, (perTurn.get(event.runtime) ?? 0) + 1);
      return {
        ...base,
        asksByTurn: new Map(state.asksByTurn).set(turn, perTurn),
      };
    }
    case "trigger": {
      // `unsure` is logged for traceability only and never affects state or eligibility.
      if (event.status === "unsure") return base;
      const prev = state.triggers.get(event.trigger) ?? DEFAULT_TRIGGER_STATUS;
      const refPkg = packageOf(event.trigger) ?? "";
      const ownSlot =
        event.package !== undefined &&
        event.package !== refPkg &&
        event.shared !== true
          ? event.package
          : undefined;
      const cur: TriggerRecord =
        ownSlot !== undefined
          ? (prev.byPackage?.get(ownSlot) ?? DEFAULT_TRIGGER_RECORD)
          : {
              armed: prev.armed,
              ...(prev.handled !== undefined ? { handled: prev.handled } : {}),
              ...(prev.held !== undefined ? { held: prev.held } : {}),
            };

      const handled = (status: HandledStatus): TriggerHandled => ({
        turn,
        status,
        ...(event.outcome !== undefined ? { outcome: event.outcome } : {}),
        ...(afterStory ? { late: true } : {}),
      });

      let nextRec: TriggerRecord;
      let firedEver = prev.firedEver;
      let firedStep: FiredStep | undefined;
      switch (event.status) {
        case "fired": {
          const earlierTurn =
            event.basis?.by === "host" &&
            event.basis.turn !== undefined &&
            event.basis.turn < turn
              ? event.basis.turn
              : cur.held && cur.held.turn < turn
                ? cur.held.turn
                : undefined;
          if (!prev.firedEver && STEP_TRIGGER_RE.test(event.trigger)) {
            firedStep = {
              step: event.trigger,
              storyTurn: earlierTurn ?? turn,
            };
          }
          firedEver = true;
          nextRec = {
            armed: false,
            handled: {
              ...handled("fired"),
              ...(earlierTurn !== undefined
                ? { storyTurn: earlierTurn, fromEarlierTurn: true }
                : {}),
            },
          };
          break;
        }
        case "missed":
          nextRec = {
            armed: false,
            handled: handled("missed"),
          };
          break;
        case "refused":
          nextRec = {
            armed: cur.armed,
            handled: handled("refused"),
          };
          break;
        case "held":
          nextRec = {
            armed: cur.armed,
            handled: handled("held"),
            held: {
              ...(event.outcome !== undefined
                ? { outcome: event.outcome }
                : {}),
              ...(event.basis !== undefined ? { basis: event.basis } : {}),
              turn,
            },
          };
          break;
        case "dropped":
          nextRec =
            cur.held && cur.held.turn < turn
              ? {
                  armed: cur.armed,
                  ...(cur.handled !== undefined
                    ? { handled: cur.handled }
                    : {}),
                }
              : {
                  armed: cur.armed,
                  handled: handled("dropped"),
                };
          break;
        case "reset":
          nextRec = {
            ...cur,
            armed: true,
          };
          break;
      }

      let status: TriggerStatus;
      if (ownSlot !== undefined) {
        const byPackage = new Map(prev.byPackage);
        byPackage.set(ownSlot, nextRec);
        status = {
          armed: prev.armed,
          firedEver,
          ...(prev.handled !== undefined ? { handled: prev.handled } : {}),
          ...(prev.held !== undefined ? { held: prev.held } : {}),
          byPackage,
        };
      } else {
        status = {
          armed: nextRec.armed,
          firedEver,
          ...(nextRec.handled !== undefined
            ? { handled: nextRec.handled }
            : {}),
          ...(nextRec.held !== undefined ? { held: nextRec.held } : {}),
          ...(prev.byPackage !== undefined
            ? { byPackage: prev.byPackage }
            : {}),
        };
      }
      // A later success of an effect
      // supersedes any un-narrated refusal for the same effect, and surfaces state-only effects to the host.
      const isEffect = isEffectBasis(event.basis);
      let pendingForHost = state.pendingForHost;
      if (event.status === "fired" && isEffect) {
        pendingForHost = [
          ...pendingForHost.filter(
            (e) =>
              !(
                e.type === "trigger" &&
                e.status === "refused" &&
                e.trigger === event.trigger
              ),
          ),
          event,
        ];
      } else if (event.status === "refused" && event.basis !== undefined) {
        pendingForHost = [...pendingForHost, event];
      }
      return {
        ...base,
        triggers: new Map(state.triggers).set(event.trigger, status),
        pendingForHost,
        ...(firedStep ? { firedSteps: [...state.firedSteps, firedStep] } : {}),
      };
    }
    case "tell":
      if (event.nextTurn) {
        return {
          ...base,
          pendingForNextTurn: [...state.pendingForNextTurn, event],
        };
      }
      return {
        ...base,
        pendingForHost: [...state.pendingForHost, event],
      };
    case "heard": {
      const entry: CharacterMemoryEntry =
        event.from !== undefined
          ? { kind: "heard", turn, from: event.from, text: event.text }
          : { kind: "told", turn, text: event.text };
      return {
        ...base,
        characterMemory: pushMap(state.characterMemory, event.character, entry),
        ...(event.from === undefined
          ? { pendingForHost: [...state.pendingForHost, event] }
          : {}),
      };
    }
    case "said":
      return {
        ...base,
        characterMemory: pushMap(state.characterMemory, event.character, {
          kind: "said",
          turn,
          text: event.text,
        }),
      };
    case "reveal": {
      const revealed = state.revealed.includes(event.item)
        ? state.revealed
        : [...state.revealed, event.item];
      return {
        ...base,
        revealed,
        pendingForHost: [...state.pendingForHost, event],
      };
    }
    case "end":
      return {
        ...base,
        ending: state.ending ?? { turn, text: event.text },
        pendingForHost: [...state.pendingForHost, event],
      };
    case "notice":
      return {
        ...base,
        notices: [...state.notices, { turn, text: event.text }],
      };
    case "plan":
      return { ...base, plan: event.text };
    case "packages": {
      const brought = new Map<string, Item>(state.packages?.brought);
      for (const item of event.brought) {
        // First-seen wins: initial stock and starting place stay fixed for the game.
        if (!brought.has(item.ref)) brought.set(item.ref, item);
      }
      let maxMineN = state.maxMineN;
      let usedMineIds = state.usedMineIds;
      const addUsedId = (id: string) => {
        if (usedMineIds.has(id)) return;
        if (usedMineIds === state.usedMineIds) {
          usedMineIds = new Set(state.usedMineIds);
        }
        (usedMineIds as Set<string>).add(id);
      };
      for (const item of event.brought) {
        if (item.package === MINE) addUsedId(item.id);
      }
      for (const addition of event.mine) {
        if (addition.n > maxMineN) maxMineN = addition.n;
        for (const rawItem of addition.items) {
          if (typeof rawItem.id === "string" && rawItem.id.trim()) {
            addUsedId(rawItem.id.trim());
          }
        }
        for (const rule of addition.lock.rules) {
          for (const rawItem of rule.items ?? []) {
            if (typeof rawItem.id === "string" && rawItem.id.trim()) {
              addUsedId(rawItem.id.trim());
            }
          }
        }
      }
      const prevMine = state.packages?.mine ?? [];
      const prevNs = new Set(prevMine.map((a) => a.n));
      const curNs = new Set(event.mine.map((a) => a.n));
      const removedMine = prevMine.filter((a) => !curNs.has(a.n));
      let nextTriggers: Map<string, TriggerStatus> | undefined;
      if (removedMine.length > 0) {
        // Clear `mine`'s per-package trigger record for removed replacements so a
        // later replacement on the same target cannot inherit a stale `held` record,
        // while leaving `firedEver`, shared records, and other packages untouched.
        const targetsOf = (list: readonly Addition[]) =>
          new Set(
            list.flatMap((add) =>
              add.lock.rules.flatMap((r) =>
                (r.items ?? []).flatMap((it) =>
                  typeof it.replaces === "string" && it.replaces.trim()
                    ? [it.replaces.trim()]
                    : [],
                ),
              ),
            ),
          );
        const stillReplaced = targetsOf(event.mine);
        for (const targetRef of targetsOf(removedMine)) {
          if (stillReplaced.has(targetRef)) continue;
          const status = state.triggers.get(targetRef);
          if (!status?.byPackage?.has(MINE)) continue;
          const nextByPkg = new Map(status.byPackage);
          nextByPkg.delete(MINE);
          nextTriggers ??= new Map(state.triggers);
          const { byPackage: _old, ...rest } = status;
          nextTriggers.set(
            targetRef,
            nextByPkg.size > 0 ? { ...rest, byPackage: nextByPkg } : rest,
          );
        }
      }
      const newlyAdded = event.mine.filter((a) => !prevNs.has(a.n));
      const pendingMineAdditions = [
        ...state.pendingMineAdditions.filter((a) => curNs.has(a.n)),
        ...newlyAdded,
      ];
      return {
        ...base,
        triggers: nextTriggers ?? state.triggers,
        packages: {
          use: event.use,
          agreed: event.agreed,
          replacing: event.replacing,
          brought,
          mine: event.mine,
        },
        maxMineN,
        usedMineIds,
        pendingMineAdditions,
      };
    }
    case "story":
      return {
        ...base,
        pendingForHost: state.pendingForNextTurn,
        pendingForNextTurn: [],
        pendingFirstForPlayer: new Set(),
        // Only clear newly-added prompts once `mine` was actually active in this story.
        pendingMineAdditions: state.packages?.use.some((p) => p.id === MINE)
          ? []
          : state.pendingMineAdditions,
        players: union(
          state.players,
          event.actions.flatMap((a) => a.character ?? []),
        ),
        stories: [
          ...state.stories,
          {
            turn,
            actions: event.actions,
            text: event.text,
            choices: event.choices,
          },
        ],
        storyPackages: state.packages
          ? new Map(state.storyPackages).set(turn, state.packages)
          : state.storyPackages,
        unkeptTurns: state.summaries.has(turn)
          ? state.unkeptTurns
          : [...state.unkeptTurns, turn],
        unsettledTurn: turn,
      };
    case "kept": {
      const summaryOnlyTurns = state.summaryOnlyTurns.has(event.turn)
        ? new Map([...state.summaryOnlyTurns].filter(([t]) => t !== event.turn))
        : state.summaryOnlyTurns;
      return {
        ...base,
        summaries: new Map(state.summaries).set(event.turn, event.summary),
        unkeptTurns: state.unkeptTurns.filter((t) => t !== event.turn),
        summaryOnlyTurns,
      };
    }
    case "settled": {
      const summaryOnlyTurns =
        event.without?.length && !state.summaries.has(turn)
          ? new Map(state.summaryOnlyTurns).set(turn, event.without)
          : state.summaryOnlyTurns;
      return {
        ...base,
        unsettledTurn:
          state.unsettledTurn === turn ? undefined : state.unsettledTurn,
        summaryOnlyTurns,
      };
    }
  }
}

export function foldLog(entries: readonly LogEntry[]): GameState {
  let state = EMPTY_STATE;
  for (const e of entries) state = apply(state, e.event, e.turn, e.seq);
  return state;
}
