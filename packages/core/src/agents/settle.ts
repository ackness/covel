/** Host `settle` tool: confirms held events first, then settles new events for this turn. */
import { formatEventCases, oneLine } from "../context/index.js";
import { cmpRef, type Draft } from "../state/index.js";
import {
  executeTriggerOutcome,
  isEventTrigger,
  runConditionTriggers,
  triggerIneligibleReason,
} from "../triggers/index.js";
import type { Json, TriggerItem } from "../types.js";
import { isRecord } from "../values.js";

/** Resolves a full trigger ref or unique bare trigger id among event triggers. */
export function resolveEventTrigger(
  raw: string,
  allEvents: ReadonlyMap<string, TriggerItem>,
):
  | { readonly ok: true; readonly trigger: TriggerItem }
  | { readonly ok: false; readonly reason: string } {
  const name = raw.trim();
  const direct = allEvents.get(name);
  if (direct) return { ok: true, trigger: direct };
  const byId = [...allEvents.values()]
    .filter((t) => t.id === name)
    .sort((a, b) => cmpRef(a.ref, b.ref));
  if (byId.length === 1) return { ok: true, trigger: byId[0]! };
  if (byId.length > 1) {
    return {
      ok: false,
      reason: `event "${name}" is ambiguous; use a full ref: ${byId.map((t) => t.ref).join(", ")}`,
    };
  }
  return { ok: false, reason: `unknown event "${name}"` };
}

export function resolveOutcomeCase(
  rawCase: Json | undefined,
  trigger: TriggerItem,
  defaultIndex?: number,
):
  | { readonly ok: true; readonly index: number }
  | { readonly ok: false; readonly reason: string } {
  if (trigger.outcomes.length <= 1) return { ok: true, index: 0 };
  if (rawCase === undefined || rawCase === null) {
    if (defaultIndex !== undefined) return { ok: true, index: defaultIndex };
    return {
      ok: false,
      reason: `specify which case happened (${formatEventCases(trigger)}), or do not report it if unclear`,
    };
  }
  if (
    typeof rawCase === "number" &&
    Number.isInteger(rawCase) &&
    rawCase >= 1 &&
    rawCase <= trigger.outcomes.length
  ) {
    return { ok: true, index: rawCase - 1 };
  }
  if (typeof rawCase === "string") {
    const trimmed = rawCase.trim();
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (num >= 1 && num <= trigger.outcomes.length)
        return { ok: true, index: num - 1 };
    }
    const lower = trimmed.toLowerCase();
    const match = trigger.outcomes.findIndex(
      (o) => o.if?.trim().toLowerCase() === lower,
    );
    if (match >= 0) return { ok: true, index: match };
  }
  return {
    ok: false,
    reason: `invalid case ${JSON.stringify(rawCase)}; choose one of: ${formatEventCases(trigger)}`,
  };
}

export function handleSettle(
  input: Json,
  draft: Draft,
  random: () => number,
): string {
  if (!isRecord(input)) return "Error: settle input must be an object.";
  const rawHeld = input.held;
  const rawEvents = input.events;
  if (rawHeld !== undefined && !Array.isArray(rawHeld))
    return 'Error: "held" must be a list.';
  if (rawEvents !== undefined && !Array.isArray(rawEvents))
    return 'Error: "events" must be a list.';

  const heldList = rawHeld ?? [];
  const eventsList = rawEvents ?? [];
  if (heldList.length === 0 && eventsList.length === 0) return "Settled: none.";

  const allEvents = new Map<string, TriggerItem>();
  for (const item of draft.library.triggers.values()) {
    if (isEventTrigger(item)) allEvents.set(item.ref, item);
  }

  const lines: string[] = [];
  const unlockedFromHeld: {
    readonly step: TriggerItem;
    readonly turn: number;
  }[] = [];

  // Phase 1: held events from earlier turns (no `when` re-check; still checks once & single ending).
  const seenHeld = new Set<string>();
  for (const entry of heldList) {
    if (
      !isRecord(entry) ||
      typeof entry.event !== "string" ||
      typeof entry.happened !== "boolean"
    ) {
      lines.push(
        'Refused held entry: needs "event" (string) and "happened" (boolean).',
      );
      continue;
    }
    const resolved = resolveEventTrigger(entry.event, allEvents);
    if (!resolved.ok) {
      lines.push(`Refused held: ${resolved.reason}.`);
      continue;
    }
    const trigger = resolved.trigger;
    if (seenHeld.has(trigger.ref)) continue;
    seenHeld.add(trigger.ref);

    const heldInfo = draft.triggerStatus(trigger.ref).held;
    if (!heldInfo) {
      lines.push(`Refused held ${trigger.ref}: this event is not held.`);
      continue;
    }
    if (!entry.happened) {
      draft.push({
        type: "trigger",
        trigger: trigger.ref,
        status: "dropped",
        basis: { by: "host" },
      });
      lines.push(`Dropped held event ${trigger.ref}.`);
      continue;
    }

    const picked = resolveOutcomeCase(entry.case, trigger, heldInfo.outcome);
    if (!picked.ok) {
      lines.push(`Refused held ${trigger.ref}: ${picked.reason}.`);
      continue;
    }
    if (heldInfo.outcome !== undefined && picked.index !== heldInfo.outcome) {
      const heldOutcome = trigger.outcomes[heldInfo.outcome];
      const heldLabel = heldOutcome?.if
        ? `case ${heldInfo.outcome + 1} ("${oneLine(heldOutcome.if, 80)}")`
        : `case ${heldInfo.outcome + 1}`;
      lines.push(
        `Refused held ${trigger.ref}: this held event was recorded for ${heldLabel}; confirm that case, or deny it (happened: false) and report the other case under "events".`,
      );
      continue;
    }
    const outcome = trigger.outcomes[picked.index]!;
    const blocked = triggerIneligibleReason(trigger, draft, {
      checkWhen: false,
      checkNotHeld: false,
      outcomeIndex: picked.index,
    });
    if (blocked !== undefined) {
      // Kernel-skipped held event omits `basis` to distinguish it from a host denial (`happened: false`).
      draft.push({
        type: "trigger",
        trigger: trigger.ref,
        status: "dropped",
      });
      lines.push(`Skipped held event ${trigger.ref}: ${blocked}.`);
      continue;
    }

    const res = executeTriggerOutcome(trigger, picked.index, draft, random, {
      basis: heldInfo.basis ?? { by: "host" },
      checkWhen: false,
      checkNotHeld: false,
    });
    if (res === "fired") {
      if (trigger.step) {
        if (trigger.step.index === trigger.step.count) {
          lines.push(
            `Settled held step ${trigger.ref} (${oneLine(trigger.name, 80)} — completed).`,
          );
        } else {
          lines.push(
            `Settled held step ${trigger.ref} (${oneLine(trigger.name, 80)}, step ${trigger.step.index}/${trigger.step.count}).`,
          );
          const nextStep = [...draft.library.triggers.values()].find(
            (t) => t.step?.after === trigger.ref,
          );
          if (nextStep) {
            unlockedFromHeld.push({ step: nextStep, turn: heldInfo.turn });
          }
        }
      } else {
        const label = outcome.if ? ` (${oneLine(outcome.if, 80)})` : "";
        lines.push(`Settled held event ${trigger.ref}${label}.`);
      }
      runConditionTriggers(draft, random);
    }
  }

  // Phase 2: new events caused in this turn.
  const seenEvents = new Set<string>();
  for (const entry of eventsList) {
    if (!isRecord(entry) || typeof entry.event !== "string") {
      lines.push('Refused event entry: needs "event" (string).');
      continue;
    }
    const resolved = resolveEventTrigger(entry.event, allEvents);
    if (!resolved.ok) {
      lines.push(`Refused: ${resolved.reason}.`);
      continue;
    }
    const trigger = resolved.trigger;
    if (seenEvents.has(trigger.ref)) continue;
    seenEvents.add(trigger.ref);

    const blocked = triggerIneligibleReason(trigger, draft, {
      allowDropped: true,
    });
    if (blocked !== undefined) {
      lines.push(`Refused ${trigger.ref}: ${blocked}.`);
      continue;
    }

    const picked = resolveOutcomeCase(entry.case, trigger);
    if (!picked.ok) {
      lines.push(`Refused ${trigger.ref}: ${picked.reason}.`);
      continue;
    }
    const outcomeBlocked = triggerIneligibleReason(trigger, draft, {
      allowDropped: true,
      checkWhen: false,
      outcomeIndex: picked.index,
    });
    if (outcomeBlocked !== undefined) {
      lines.push(`Refused ${trigger.ref}: ${outcomeBlocked}.`);
      continue;
    }

    const outcome = trigger.outcomes[picked.index]!;
    const because =
      typeof entry.because === "string" ? oneLine(entry.because, 300) : "";
    const res = executeTriggerOutcome(trigger, picked.index, draft, random, {
      basis: { by: "host", ...(because ? { because } : {}) },
      allowDropped: true,
      checkWhen: false,
    });
    if (res === "fired") {
      if (trigger.step) {
        if (trigger.step.index === trigger.step.count) {
          lines.push(
            `Settled ${trigger.ref} (${oneLine(trigger.name, 80)} — completed).`,
          );
        } else {
          lines.push(
            `Settled ${trigger.ref} (${oneLine(trigger.name, 80)}, step ${trigger.step.index}/${trigger.step.count}).`,
          );
        }
      } else {
        const label = outcome.if ? ` (${oneLine(outcome.if, 80)})` : "";
        lines.push(`Settled ${trigger.ref}${label}.`);
      }
      runConditionTriggers(draft, random);
    }
  }

  for (const { step, turn } of unlockedFromHeld) {
    if (
      triggerIneligibleReason(step, draft, { allowDropped: true }) === undefined
    ) {
      lines.push(
        `Next step ${step.ref} (${oneLine(step.name, 80)}, step ${step.step!.index}/${step.step!.count}: "${oneLine(step.event ?? "", 160)}") is now unlocked; if the turn ${turn} story already showed it happening too, report it with settle as well.`,
      );
    }
  }

  return lines.join("\n");
}
