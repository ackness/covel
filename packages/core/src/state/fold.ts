/** Single log reducer (`apply`) and `foldLog`, plus small shared value helpers. */
import type {
  Actor,
  AppliedChange,
  Item,
  Json,
  LogEntry,
  LogEvent,
  PlayerAction,
} from "../types.js";
import { toJson } from "../values.js";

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

export function copyJson(value: Json): Json {
  const res = toJson(value);
  return res.ok ? res.value : null;
}

export function copyItem<T extends Item>(item: T): T {
  const res = toJson(item as unknown);
  return res.ok ? (res.value as unknown as T) : item;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Applies one log event, returning the next immutable GameState. */
export function apply(
  state: GameState,
  event: LogEvent,
  turn: number,
  seq = state.seq,
): GameState {
  const nextTurn = Math.max(state.turn, turn);
  const baseTells = turn > state.turn ? [] : state.pendingTells;
  const base: GameState = {
    ...state,
    turn: nextTurn,
    seq: Math.max(state.seq, seq),
    pendingTells: baseTells,
  };

  switch (event.type) {
    case "change": {
      const { change } = event;
      const changesByTurn = new Map(state.changesByTurn);
      changesByTurn.set(turn, [
        ...(changesByTurn.get(turn) ?? []),
        { by: event.by, change },
      ]);
      if (change.key !== undefined) {
        const eachValues = new Map(state.eachValues);
        const perChar = new Map(eachValues.get(change.state));
        perChar.set(change.key, change.after);
        eachValues.set(change.state, perChar);
        return { ...base, eachValues, changesByTurn };
      }
      const values = new Map(state.values);
      values.set(change.state, change.after);
      return { ...base, values, changesByTurn };
    }
    case "create": {
      const created = new Map(state.created);
      created.set(event.item.ref, event.item);
      return { ...base, created };
    }
    case "call": {
      const recentAbilities = [
        event.ability,
        ...state.recentAbilities.filter((r) => r !== event.ability),
      ];
      const callsByTurn = new Map(state.callsByTurn);
      callsByTurn.set(turn, [
        ...(callsByTurn.get(turn) ?? []),
        { ability: event.ability, input: event.input, output: event.output },
      ]);
      return { ...base, recentAbilities, callsByTurn };
    }
    case "trigger": {
      const triggers = new Map(state.triggers);
      const prev = triggers.get(event.trigger);
      triggers.set(
        event.trigger,
        event.status === "fired"
          ? { armed: false, firedEver: true, lastFiredTurn: turn }
          : {
              armed: true,
              firedEver: prev?.firedEver ?? false,
              lastFiredTurn: prev?.lastFiredTurn,
            },
      );
      return { ...base, triggers };
    }
    case "tell":
      return {
        ...base,
        pendingTells:
          turn >= nextTurn
            ? [...baseTells, { from: event.from, text: event.text }]
            : baseTells,
      };
    case "plan":
      return { ...base, plan: event.text };
    case "story":
      return {
        ...base,
        stories: [
          ...state.stories,
          {
            turn,
            actions: event.actions,
            text: event.text,
            choices: event.choices,
          },
        ],
        unkeptTurns: state.summaries.has(turn)
          ? state.unkeptTurns
          : [...state.unkeptTurns, turn],
        unsettledTurn: turn,
      };
    case "kept": {
      const summaries = new Map(state.summaries);
      summaries.set(event.turn, event.summary);
      return {
        ...base,
        summaries,
        unkeptTurns: state.unkeptTurns.filter((t) => t !== event.turn),
      };
    }
    case "settled":
      return {
        ...base,
        unsettledTurn:
          state.unsettledTurn === turn ? undefined : state.unsettledTurn,
      };
  }
}

export function foldLog(entries: readonly LogEntry[]): GameState {
  let state = EMPTY_STATE;
  for (const e of entries) state = apply(state, e.event, e.turn, e.seq);
  return state;
}
