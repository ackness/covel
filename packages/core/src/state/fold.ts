/** Single log reducer (`apply`), `foldLog`, and small state/path helpers. */
import type {
  Actor,
  AppliedChange,
  Item,
  Json,
  LogEntry,
  LogEvent,
  PlayerAction,
  StateItem,
} from "../types.js";
import { isRecord, toJson } from "../values.js";

export interface StoryTurn {
  readonly turn: number;
  readonly actions: readonly PlayerAction[];
  readonly text: string;
  readonly choices: readonly string[];
}
export interface TriggerStatus {
  readonly armed: boolean;
  readonly firedEver: boolean;
  readonly lastFiredTurn?: number;
}
export interface PendingTell {
  readonly from: string;
  readonly text: string;
}
export interface RecordedChange {
  readonly by: Actor;
  readonly change: AppliedChange;
}
export interface RecordedCall {
  readonly ability: string;
  readonly input: Json;
  readonly output: Json;
}

export interface GameState {
  readonly turn: number;
  readonly seq: number;
  readonly values: ReadonlyMap<string, Json>;
  readonly eachValues: ReadonlyMap<string, ReadonlyMap<string, Json>>;
  readonly created: ReadonlyMap<string, Item>;
  readonly plan?: string;
  readonly triggers: ReadonlyMap<string, TriggerStatus>;
  readonly pendingTells: readonly PendingTell[];
  readonly stories: readonly StoryTurn[];
  readonly summaries: ReadonlyMap<number, string>;
  readonly unkeptTurns: readonly number[];
  readonly unsettledTurn?: number;
  readonly changesByTurn: ReadonlyMap<number, readonly RecordedChange[]>;
  readonly callsByTurn: ReadonlyMap<number, readonly RecordedCall[]>;
  readonly recentAbilities: readonly string[];
}

export const EMPTY_STATE: GameState = {
  turn: 0,
  seq: 0,
  values: new Map(),
  eachValues: new Map(),
  created: new Map(),
  triggers: new Map(),
  pendingTells: [],
  stories: [],
  summaries: new Map(),
  unkeptTurns: [],
  changesByTurn: new Map(),
  callsByTurn: new Map(),
  recentAbilities: [],
};

export const copyJson = (value: Json): Json => {
  const r = toJson(value);
  return r.ok ? r.value : null;
};
export const copyItem = <T extends Item>(item: T): T => {
  const r = toJson(item as unknown);
  return r.ok ? (r.value as unknown as T) : item;
};
export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

export const packageOf = (ref: string): string | undefined => {
  const i = ref.indexOf("#");
  return i > 0 ? ref.slice(0, i) : undefined;
};

/** True when two record paths touch the same or nested fields. */
export function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function traversePath(value: Json, path: readonly string[]): Json | undefined {
  let cur: Json = value;
  for (const part of path) {
    if (!isRecord(cur) || !Object.hasOwn(cur, part)) return undefined;
    cur = cur[part]!;
  }
  return cur;
}

export function readStateValue(
  stateItem: StateItem,
  state: GameState,
  charRef?: string,
): Json {
  if (stateItem.each === "character") {
    if (!charRef) return stateItem.initial;
    const perChar = state.eachValues.get(stateItem.ref);
    return perChar?.has(charRef) ? perChar.get(charRef)! : stateItem.initial;
  }
  return state.values.has(stateItem.ref)
    ? state.values.get(stateItem.ref)!
    : stateItem.initial;
}

function appendMap<K, V>(
  map: ReadonlyMap<K, readonly V[]>,
  key: K,
  value: V,
): Map<K, readonly V[]> {
  return new Map(map).set(key, [...(map.get(key) ?? []), value]);
}

/** Applies one log event, returning the next immutable GameState. */
export function apply(
  state: GameState,
  event: LogEvent,
  turn: number,
  seq = state.seq,
): GameState {
  const nextTurn = Math.max(state.turn, turn);
  const tells = turn > state.turn ? [] : state.pendingTells;
  const base: GameState = {
    ...state,
    turn: nextTurn,
    seq: Math.max(state.seq, seq),
    pendingTells: tells,
  };

  switch (event.type) {
    case "change": {
      const { change } = event;
      const changesByTurn = appendMap(state.changesByTurn, turn, {
        by: event.by,
        change,
      });
      if (change.key !== undefined) {
        const eachValues = new Map(state.eachValues);
        eachValues.set(
          change.state,
          new Map(eachValues.get(change.state)).set(change.key, change.after),
        );
        return { ...base, eachValues, changesByTurn };
      }
      return {
        ...base,
        values: new Map(state.values).set(change.state, change.after),
        changesByTurn,
      };
    }
    case "create":
      return {
        ...base,
        created: new Map(state.created).set(event.item.ref, event.item),
      };
    case "call":
      return {
        ...base,
        recentAbilities: [
          event.ability,
          ...state.recentAbilities.filter((r) => r !== event.ability),
        ],
        callsByTurn: appendMap(state.callsByTurn, turn, {
          ability: event.ability,
          input: event.input,
          output: event.output,
        }),
      };
    case "trigger": {
      const prev = state.triggers.get(event.trigger);
      const status: TriggerStatus =
        event.status === "fired"
          ? { armed: false, firedEver: true, lastFiredTurn: turn }
          : {
              armed: true,
              firedEver: prev?.firedEver ?? false,
              lastFiredTurn: prev?.lastFiredTurn,
            };
      return { ...base, triggers: new Map(state.triggers).set(event.trigger, status) };
    }
    case "tell":
      return {
        ...base,
        pendingTells:
          turn >= nextTurn ? [...tells, { from: event.from, text: event.text }] : tells,
      };
    case "plan":
      return { ...base, plan: event.text };
    case "story":
      return {
        ...base,
        stories: [
          ...state.stories,
          { turn, actions: event.actions, text: event.text, choices: event.choices },
        ],
        unkeptTurns: state.summaries.has(turn)
          ? state.unkeptTurns
          : [...state.unkeptTurns, turn],
        unsettledTurn: turn,
      };
    case "kept":
      return {
        ...base,
        summaries: new Map(state.summaries).set(event.turn, event.summary),
        unkeptTurns: state.unkeptTurns.filter((t) => t !== event.turn),
      };
    case "settled":
      return {
        ...base,
        unsettledTurn: state.unsettledTurn === turn ? undefined : state.unsettledTurn,
      };
  }
}

export function foldLog(entries: readonly LogEntry[]): GameState {
  let state = EMPTY_STATE;
  for (const e of entries) state = apply(state, e.event, e.turn, e.seq);
  return state;
}
