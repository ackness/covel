/**
 * Walks a game log and attributes keeper records (changes, created items, and
 * summaries) to the story named by the following `kept` event rather than the
 * turn in which catch-up ran. Shared by `covel play /log` and `covel trial`.
 */
import type {
  Actor,
  AppliedChange,
  EventBasis,
  Give,
  Holder,
  Item,
  Json,
  LogEntry,
  PlayerAction,
  TriggerStatusName,
} from "@covel/core";

export interface StoryChange {
  readonly by: Actor;
  readonly change: AppliedChange;
}

export interface StoryGive {
  readonly by: Actor;
  readonly gives: readonly Give[];
  readonly why: string;
}

export interface StoryMove {
  readonly by: Actor;
  readonly who: Holder;
  readonly to: string;
}

export interface StoryCreated {
  readonly by: Actor;
  readonly item: Item;
}

export interface StoryTrigger {
  readonly trigger: string;
  readonly package?: string;
  readonly status: TriggerStatusName;
  readonly outcome?: number;
  readonly basis?: EventBasis;
  readonly reason?: string;
}

export interface StoryReveal {
  readonly by: Actor;
  readonly item: string;
}

export interface StoryEnding {
  readonly by: Actor;
  readonly text: string;
}

export interface StoryAbilityCall {
  readonly by: Actor;
  readonly runtime: string;
  readonly input: Json;
  readonly output: Json;
}

export interface StorySaid {
  readonly character: string;
  readonly text: string;
}

export interface StoryRecords {
  readonly turn: number;
  actions: readonly PlayerAction[];
  story?: string;
  readonly said: StorySaid[];
  readonly changes: StoryChange[];
  readonly gives: StoryGive[];
  readonly moves: StoryMove[];
  readonly created: StoryCreated[];
  readonly triggers: StoryTrigger[];
  readonly triggersFired: string[];
  readonly reveals: StoryReveal[];
  readonly endings: StoryEnding[];
  readonly notices: string[];
  readonly extraAbilityCalls: StoryAbilityCall[];
  abilityRan: boolean;
  summary?: string;
  without?: readonly string[];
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
        said: [],
        changes: [],
        gives: [],
        moves: [],
        created: [],
        triggers: [],
        triggersFired: [],
        reveals: [],
        endings: [],
        notices: [],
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
      } else if (e.event.type === "give") {
        dst.gives.push({
          by: e.event.by,
          gives: e.event.gives,
          why: e.event.why,
        });
      } else if (e.event.type === "move") {
        dst.moves.push({ by: e.event.by, who: e.event.who, to: e.event.to });
      } else if (e.event.type === "create") {
        dst.created.push({ by: e.event.by, item: e.event.item });
      }
    }
    pendingKeeper.length = 0;
  };

  for (const e of entries) {
    const ev = e.event;
    if (
      (ev.type === "change" ||
        ev.type === "give" ||
        ev.type === "move" ||
        ev.type === "create") &&
      ev.by.kind === "keeper"
    ) {
      pendingKeeper.push(e);
      continue;
    }
    if (ev.type === "kept") {
      flushKeeper(ev.turn);
      const target = get(ev.turn);
      target.summary = ev.summary;
      if (ev.without?.length) target.without = ev.without;
      continue;
    }
    if (ev.type === "settled") {
      flushKeeper(e.turn);
      continue;
    }
    if (
      ev.type === "packages" ||
      ev.type === "plan" ||
      ev.type === "player" ||
      ev.type === "tell" ||
      ev.type === "heard"
    ) {
      continue;
    }

    const dst = get(e.turn);
    if (ev.type === "story") {
      dst.actions = ev.actions;
      dst.story = ev.text;
    } else if (ev.type === "said") {
      dst.said.push({ character: ev.character, text: ev.text });
    } else if (ev.type === "change") {
      dst.changes.push({ by: ev.by, change: ev.change });
    } else if (ev.type === "give") {
      dst.gives.push({ by: ev.by, gives: ev.gives, why: ev.why });
    } else if (ev.type === "move") {
      dst.moves.push({ by: ev.by, who: ev.who, to: ev.to });
    } else if (ev.type === "create") {
      dst.created.push({ by: ev.by, item: ev.item });
    } else if (ev.type === "trigger") {
      dst.triggers.push({
        trigger: ev.trigger,
        ...(ev.package !== undefined ? { package: ev.package } : {}),
        status: ev.status,
        ...(ev.outcome !== undefined ? { outcome: ev.outcome } : {}),
        ...(ev.basis !== undefined ? { basis: ev.basis } : {}),
        ...(ev.reason !== undefined ? { reason: ev.reason } : {}),
      });
      if (ev.status === "fired") dst.triggersFired.push(ev.trigger);
    } else if (ev.type === "reveal") {
      dst.reveals.push({ by: ev.by, item: ev.item });
    } else if (ev.type === "end") {
      dst.endings.push({ by: ev.by, text: ev.text });
    } else if (ev.type === "notice") {
      dst.notices.push(ev.text);
    } else if (ev.type === "call") {
      dst.abilityRan = true;
      if (ev.by.kind !== "host") {
        dst.extraAbilityCalls.push({
          by: ev.by,
          runtime: ev.runtime,
          input: ev.input,
          output: ev.output,
        });
      }
    }
  }
  return byTurn;
}

export function formatEventBasis(basis: EventBasis): string {
  if (basis.by === "host") {
    const turnPart = basis.turn !== undefined ? `, turn ${basis.turn}` : "";
    return basis.because
      ? `by host${turnPart}: ${basis.because}`
      : `by host${turnPart}`;
  }
  if (basis.by === "player") return "by player";
  if (basis.by === "trigger") return `by trigger ${basis.trigger}`;
  if (basis.by === "runtime") return `by runtime ${basis.runtime}`;
  const parts: string[] = [];
  if (basis.probability !== undefined)
    parts.push(`p=${basis.probability.toFixed(2)}`);
  if (basis.paragraph !== undefined) parts.push(`paragraph ${basis.paragraph}`);
  return parts.length > 0 ? `by judge, ${parts.join(", ")}` : "by judge";
}
