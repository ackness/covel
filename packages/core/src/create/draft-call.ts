/**
 * Shared `draft` tool-call parsing and step/skip tracking for the authoring
 * agent in both world-creation (`organize.ts`) and mid-game extension
 * (`extend.ts`) modes.
 */
import type { Json } from "../types.js";
import { isRecord, toJson } from "../values.js";
import { checkKeys } from "./record.js";

export interface ParsedDraftCall {
  readonly raw: Readonly<Record<string, Json>>;
  readonly errors: string[];
  readonly removeSet: ReadonlySet<string>;
  readonly removeDupes: ReadonlySet<string>;
  readonly rawItems: readonly Json[] | undefined;
  readonly conflictedReasons: ReadonlyMap<string, string>;
  readonly done: boolean;
}

/**
 * Validates the common outer envelope of a `draft` tool call: top-level keys,
 * `remove` list and duplicates, `items` list and duplicate/conflicting IDs,
 * and `done` boolean type.
 */
export function parseDraftCall(
  input: unknown,
  opts: {
    readonly allowedKeys: readonly string[];
    readonly itemsShape: string;
  },
):
  | { readonly ok: false; readonly error: string }
  | { readonly ok: true; readonly call: ParsedDraftCall } {
  const clean = toJson(input);
  if (!clean.ok || !isRecord(clean.value)) {
    return {
      ok: false,
      error: `Error: draft input must be a JSON object (${clean.ok ? "got non-object" : clean.reason}).`,
    };
  }
  const raw = clean.value;
  const errors: string[] = [];
  checkKeys(raw, opts.allowedKeys, "draft", errors);

  const removeSet = new Set<string>();
  const removeDupes = new Set<string>();
  if (raw.remove !== undefined) {
    if (!Array.isArray(raw.remove)) {
      errors.push('"remove" must be a list of item id strings');
    } else {
      raw.remove.forEach((id, i) => {
        if (typeof id !== "string" || !id.trim()) {
          errors.push(`remove[${i}] must be a non-empty item id`);
          return;
        }
        const trimmed = id.trim();
        if (!removeSet.has(trimmed)) removeSet.add(trimmed);
        else if (!removeDupes.has(trimmed)) {
          removeDupes.add(trimmed);
          errors.push(
            `remove: duplicate item id "${trimmed}" in the same call`,
          );
        }
      });
    }
  }

  let rawItems: readonly Json[] | undefined;
  const itemIdCounts = new Map<string, number>();
  if (raw.items !== undefined) {
    if (!Array.isArray(raw.items)) {
      errors.push(`"items" must be a list of ${opts.itemsShape} objects`);
    } else {
      rawItems = raw.items;
      for (const entry of rawItems) {
        const id =
          isRecord(entry) &&
          isRecord(entry.item) &&
          typeof entry.item.id === "string"
            ? entry.item.id.trim()
            : "";
        if (id) itemIdCounts.set(id, (itemIdCounts.get(id) ?? 0) + 1);
      }
    }
  }

  const conflictedReasons = new Map<string, string>();
  for (const [id, count] of itemIdCounts) {
    if (count > 1) {
      conflictedReasons.set(
        id,
        `items: duplicate item id "${id}" in the same call; submit each id once per call`,
      );
    } else if (removeSet.has(id)) {
      conflictedReasons.set(
        id,
        `item id "${id}" appears in both "items" and "remove" in the same call`,
      );
    }
  }

  if (raw.done !== undefined && typeof raw.done !== "boolean") {
    errors.push('"done" must be true or false');
  }

  return {
    ok: true,
    call: {
      raw,
      errors,
      removeSet,
      removeDupes,
      rawItems,
      conflictedReasons,
      done: raw.done === true,
    },
  };
}

/** Tracks agent-loop step budget and repeated skipped tool calls (text-only or wrong tool name). */
export function createDraftStepTracker(opts: {
  readonly maxSteps: number;
  readonly reminder: string;
  readonly onGiveUp: (text: string) => void;
}) {
  let stepCount = 0;
  let lastStepSeen = -1;
  let skippedTools = 0;
  let gaveUp = false;
  return {
    recordStep(step: number): void {
      if (step !== lastStepSeen) {
        lastStepSeen = step;
        stepCount++;
      }
    },
    exhausted: (): boolean => gaveUp || stepCount >= opts.maxSteps,
    onSkippedTool(text: string): string | undefined {
      stepCount++;
      skippedTools++;
      if (skippedTools >= 2 || stepCount >= opts.maxSteps) {
        gaveUp = true;
        opts.onGiveUp(text);
        return undefined;
      }
      return opts.reminder;
    },
  };
}
