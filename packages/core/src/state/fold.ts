/**
 * Reconstructs the derived GameState by folding the append-only log.
 * State initial values come from the library, never from the log.
 */
import type {
  Actor,
  AppliedChange,
  Item,
  Json,
  LogEntry,
  PlayerAction,
} from "../types.js";

export interface StoryTurn {
  readonly turn: number;
  readonly actions: readonly PlayerAction[];
  readonly text: string;
  readonly choices: readonly string[];
}

export interface TriggerStatus {
  /** True when never fired or reset since the last fire. */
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
  /** Values of global states that have been changed in the log. */
  readonly values: ReadonlyMap<string, Json>;
  /** Values of each: character states, keyed by state ref then character ref. */
  readonly eachValues: ReadonlyMap<string, ReadonlyMap<string, Json>>;
  /** Items created during play (package SESSION), keyed by full ref. */
  readonly created: ReadonlyMap<string, Item>;
  readonly plan?: string;
  readonly triggers: ReadonlyMap<string, TriggerStatus>;
  /** Tells logged in the last finished turn, to be brought into the next turn. */
  readonly pendingTells: readonly PendingTell[];
  readonly stories: readonly StoryTurn[];
  /** Keeper summaries keyed by the story turn each kept event covers. */
  readonly summaries: ReadonlyMap<number, string>;
  /** Turns with a story that no "kept" event covers yet, oldest first. */
  readonly unkeptTurns: readonly number[];
  /** Turn number if the log ends with a story whose "settled" event has not been stored yet. */
  readonly unsettledTurn?: number;
  /** Changes recorded in each turn, for keeper de-duplication. */
  readonly changesByTurn: ReadonlyMap<number, readonly RecordedChange[]>;
  /** Executed ability calls per turn, for same-turn deduplication across host and triggers. */
  readonly callsByTurn: ReadonlyMap<number, readonly RecordedCall[]>;
  /** Ability refs called in the log, most recent first. */
  readonly recentAbilities: readonly string[];
}

export function foldLog(entries: readonly LogEntry[]): GameState {
  let turn = 0;
  let seq = 0;
  const values = new Map<string, Json>();
  const eachValues = new Map<string, Map<string, Json>>();
  const created = new Map<string, Item>();
  let plan: string | undefined;
  const triggers = new Map<string, TriggerStatus>();
  const tellsByTurn = new Map<number, PendingTell[]>();
  const stories: StoryTurn[] = [];
  const summaries = new Map<number, string>();
  const keptTurns = new Set<number>();
  let unsettledTurn: number | undefined;
  const changesByTurn = new Map<number, RecordedChange[]>();
  const callsByTurn = new Map<number, RecordedCall[]>();
  const recentAbilityOrder: string[] = [];

  for (const entry of entries) {
    if (entry.turn > turn) turn = entry.turn;
    if (entry.seq > seq) seq = entry.seq;

    const event = entry.event;
    switch (event.type) {
      case "change": {
        const { change } = event;
        if (change.key !== undefined) {
          let perChar = eachValues.get(change.state);
          if (!perChar) {
            perChar = new Map<string, Json>();
            eachValues.set(change.state, perChar);
          }
          perChar.set(change.key, change.after);
        } else {
          values.set(change.state, change.after);
        }
        let turnList = changesByTurn.get(entry.turn);
        if (!turnList) {
          turnList = [];
          changesByTurn.set(entry.turn, turnList);
        }
        turnList.push({ by: event.by, change });
        break;
      }
      case "create": {
        created.set(event.item.ref, event.item);
        break;
      }
      case "call": {
        const idx = recentAbilityOrder.indexOf(event.ability);
        if (idx >= 0) recentAbilityOrder.splice(idx, 1);
        recentAbilityOrder.unshift(event.ability);
        let calls = callsByTurn.get(entry.turn);
        if (!calls) {
          calls = [];
          callsByTurn.set(entry.turn, calls);
        }
        calls.push({
          ability: event.ability,
          input: event.input,
          output: event.output,
        });
        break;
      }
      case "trigger": {
        const prev = triggers.get(event.trigger);
        if (event.status === "fired") {
          triggers.set(event.trigger, {
            armed: false,
            firedEver: true,
            lastFiredTurn: entry.turn,
          });
        } else {
          triggers.set(event.trigger, {
            armed: true,
            firedEver: prev?.firedEver ?? false,
            ...(prev?.lastFiredTurn !== undefined
              ? { lastFiredTurn: prev.lastFiredTurn }
              : {}),
          });
        }
        break;
      }
      case "tell": {
        let list = tellsByTurn.get(entry.turn);
        if (!list) {
          list = [];
          tellsByTurn.set(entry.turn, list);
        }
        list.push({ from: event.from, text: event.text });
        break;
      }
      case "plan": {
        plan = event.text;
        break;
      }
      case "story": {
        stories.push({
          turn: entry.turn,
          actions: event.actions,
          text: event.text,
          choices: event.choices,
        });
        unsettledTurn = entry.turn;
        break;
      }
      case "kept": {
        keptTurns.add(event.turn);
        summaries.set(event.turn, event.summary);
        break;
      }
      case "settled": {
        if (unsettledTurn === entry.turn) unsettledTurn = undefined;
        break;
      }
    }
  }

  const pendingTells = turn > 0 ? (tellsByTurn.get(turn) ?? []) : [];
  const unkeptTurns = stories
    .filter((story) => !keptTurns.has(story.turn))
    .map((story) => story.turn);

  return {
    turn,
    seq,
    values,
    eachValues,
    created,
    ...(plan !== undefined ? { plan } : {}),
    triggers,
    pendingTells,
    stories,
    summaries,
    unkeptTurns,
    ...(unsettledTurn !== undefined ? { unsettledTurn } : {}),
    changesByTurn,
    callsByTurn,
    recentAbilities: recentAbilityOrder,
  };
}
