/**
 * Walks a game log and attributes keeper records (changes, created items, and
 * summaries) to the story named by the following `kept` event rather than the
 * turn in which catch-up ran. Shared by `covel play /log` and `covel trial`.
 */
import type {
  Actor,
  AppliedChange,
  Item,
  Json,
  LogEntry,
  PlayerAction,
} from "@covel/core";

export interface StoryChange {
  readonly by: Actor;
  readonly change: AppliedChange;
}

export interface StoryCreated {
  readonly by: Actor;
  readonly item: Item;
}

export interface StoryAbilityCall {
  readonly by: Actor;
  readonly ability: string;
  readonly input: Json;
  readonly output: Json;
}

export interface StoryRecords {
  readonly turn: number;
  actions: readonly PlayerAction[];
  story?: string;
  readonly changes: StoryChange[];
  readonly created: StoryCreated[];
  readonly triggersFired: string[];
  readonly extraAbilityCalls: StoryAbilityCall[];
  abilityRan: boolean;
  summary?: string;
}

export function recordsByStory(
  entries: readonly LogEntry[],
): Map<number, StoryRecords> {
  const byTurn = new Map<number, StoryRecords>();
  const get = (turn: number): StoryRecords => {
    let rec = byTurn.get(turn);
    if (!rec) {
      rec = {
        turn,
        actions: [],
        changes: [],
        created: [],
        triggersFired: [],
        extraAbilityCalls: [],
        abilityRan: false,
      };
      byTurn.set(turn, rec);
    }
    return rec;
  };

  const pendingKeeper: LogEntry[] = [];
  const flushKeeper = (targetTurn: number): void => {
    if (pendingKeeper.length === 0) return;
    const dst = get(targetTurn);
    for (const e of pendingKeeper) {
      if (e.event.type === "change") {
        dst.changes.push({ by: e.event.by, change: e.event.change });
      } else if (e.event.type === "create") {
        dst.created.push({ by: e.event.by, item: e.event.item });
      }
    }
    pendingKeeper.length = 0;
  };

  for (const e of entries) {
    const ev = e.event;
    if (
      (ev.type === "change" || ev.type === "create") &&
      ev.by.kind === "keeper"
    ) {
      pendingKeeper.push(e);
      continue;
    }
    if (ev.type === "kept") {
      flushKeeper(ev.turn);
      get(ev.turn).summary = ev.summary;
      continue;
    }
    if (ev.type === "settled") {
      flushKeeper(e.turn);
      continue;
    }

    const dst = get(e.turn);
    if (ev.type === "story") {
      dst.actions = ev.actions;
      dst.story = ev.text;
    } else if (ev.type === "change") {
      dst.changes.push({ by: ev.by, change: ev.change });
    } else if (ev.type === "create") {
      dst.created.push({ by: ev.by, item: ev.item });
    } else if (ev.type === "trigger" && ev.status === "fired") {
      dst.triggersFired.push(ev.trigger);
    } else if (ev.type === "call") {
      dst.abilityRan = true;
      if (ev.by.kind !== "host") {
        dst.extraAbilityCalls.push({
          by: ev.by,
          ability: ev.ability,
          input: ev.input,
          output: ev.output,
        });
      }
    }
  }
  return byTurn;
}
