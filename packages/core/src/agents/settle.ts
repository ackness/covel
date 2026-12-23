/** Host `settle` tool: confirms held events first, then settles new events for this turn. */
import {
  formatAfterStepClause,
  formatEventCases,
  oneLine,
} from "../context/index.js";
import { cmpRef, type Draft } from "../state/index.js";
import {
  executeTriggerOutcome,
  isEventTrigger,
  runConditionTriggers,
  triggerIneligibleReason,
  triggerOwnerMeta,
} from "../triggers/index.js";
import type { Json, TriggerItem } from "../types.js";
import { isRecord } from "../values.js";
import { validateSettleSpeech, type TurnSpeechItem } from "./acts.js";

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

/**
 * Returns the earlier story turn when `trigger` is the next unconfirmed step of
 * a step just confirmed for that earlier turn in this turn, so the host can
 * confirm it under `held` in the same or a follow-up `settle` call.
 */
function earlierFollowUpTurn(
  trigger: TriggerItem,
  draft: Draft,
  deniedFollowUps: ReadonlySet<string>,
): number | undefined {
  if (deniedFollowUps.has(trigger.ref)) return undefined;
  if (draft.triggerStatus(trigger.ref).firedEver) return undefined;
  const afterRef = trigger.step?.after;
  if (!afterRef) return undefined;
  const prev = draft.triggerStatus(afterRef).handled;
  return prev?.status === "fired" &&
    prev.turn === draft.turn &&
    prev.storyTurn !== undefined
    ? prev.storyTurn
    : undefined;
}

export interface SettleSpeechOptions {
  /** Reject malformed or unresolved settle calls atomically before first speech delivery. */
  readonly strictFirstSettle: boolean;
  readonly items: readonly TurnSpeechItem[];
  readonly players: ReadonlySet<string>;
  readonly speechAlreadyDelivered: boolean;
}

export interface SettleOutcome {
  readonly text: string;
  readonly valid: boolean;
  readonly speechAssigned: ReadonlyMap<number, string>;
}

export function handleSettle(
  input: Json,
  draft: Draft,
  random: () => number,
  deniedFollowUps: Set<string> = new Set(),
): string {
  return handleSettleWithResult(input, draft, random, deniedFollowUps).text;
}

export function handleSettleWithResult(
  input: Json,
  outerDraft: Draft,
  random: () => number,
  outerDenied: Set<string> = new Set(),
  speechOpts?: SettleSpeechOptions,
): SettleOutcome {
  const invalid = (text: string): SettleOutcome => ({
    text,
    valid: false,
    speechAssigned: new Map(),
  });
  if (!isRecord(input))
    return invalid("Error: settle input must be an object.");
  const rawHeld = input.held;
  const rawEvents = input.events;
  const rawSpeech = input.speech;
  if (rawHeld !== undefined && !Array.isArray(rawHeld))
    return invalid('Error: "held" must be a list.');
  if (rawEvents !== undefined && !Array.isArray(rawEvents))
    return invalid('Error: "events" must be a list.');
  if (rawSpeech !== undefined && !Array.isArray(rawSpeech))
    return invalid('Error: "speech" must be a list.');

  const heldList = rawHeld ?? [];
  const eventsList = rawEvents ?? [];
  const strict = speechOpts?.strictFirstSettle === true;
  const checkedSpeech =
    speechOpts && !speechOpts.speechAlreadyDelivered && rawSpeech !== undefined
      ? validateSettleSpeech(
          rawSpeech,
          speechOpts.items,
          outerDraft.library,
          speechOpts.players,
        )
      : undefined;
  if (strict && checkedSpeech?.formatError)
    return invalid(checkedSpeech.formatError);

  const draft = strict ? outerDraft.fork() : outerDraft;
  const deniedFollowUps = strict ? new Set(outerDenied) : outerDenied;
  let hasCallError = false;

  const allEvents = new Map<string, TriggerItem>();
  for (const item of draft.library.triggers.values()) {
    if (isEventTrigger(item)) allEvents.set(item.ref, item);
  }

  const lines: string[] = [];
  const unlockedFromHeld: {
    readonly step: TriggerItem;
    readonly turn: number;
    readonly afterSentence: string;
  }[] = [];

  const recordNextStep = (stepTrigger: TriggerItem, storyTurn: number) => {
    const nextStep = [...draft.library.triggers.values()].find(
      (t) => t.step?.after === stepTrigger.ref,
    );
    if (nextStep) {
      unlockedFromHeld.push({
        step: nextStep,
        turn: storyTurn,
        afterSentence: stepTrigger.event ?? "",
      });
    }
  };

  // Phase 1: held events from earlier turns (and follow-up steps unlocked for that same earlier turn).
  const seenHeld = new Set<string>();
  for (const entry of heldList) {
    if (
      !isRecord(entry) ||
      typeof entry.event !== "string" ||
      typeof entry.happened !== "boolean"
    ) {
      hasCallError = true;
      lines.push(
        'Refused held entry: needs "event" (string) and "happened" (boolean).',
      );
      continue;
    }
    const resolved = resolveEventTrigger(entry.event, allEvents);
    if (!resolved.ok) {
      hasCallError = true;
      lines.push(`Refused held: ${resolved.reason}.`);
      continue;
    }
    const trigger = resolved.trigger;
    if (seenHeld.has(trigger.ref)) continue;
    seenHeld.add(trigger.ref);

    const heldInfo = draft.triggerStatusFor(trigger).held;
    const followUpTurn = heldInfo
      ? undefined
      : earlierFollowUpTurn(trigger, draft, deniedFollowUps);
    if (!heldInfo && followUpTurn === undefined) {
      lines.push(`Refused held ${trigger.ref}: this event is not held.`);
      continue;
    }
    if (!entry.happened) {
      if (heldInfo) {
        draft.push({
          type: "trigger",
          trigger: trigger.ref,
          ...triggerOwnerMeta(trigger),
          status: "dropped",
          basis: { by: "host" },
        });
        lines.push(`Dropped held event ${trigger.ref}.`);
      } else {
        // Remember the denial for this host turn so later `held` calls refuse it
        // without writing `dropped`, keeping it open for `events` and the judge.
        deniedFollowUps.add(trigger.ref);
        lines.push(
          `Noted ${trigger.ref} did not happen in turn ${followUpTurn}; it stays open for this turn.`,
        );
      }
      continue;
    }

    const picked = resolveOutcomeCase(entry.case, trigger, heldInfo?.outcome);
    if (!picked.ok) {
      hasCallError = true;
      lines.push(`Refused held ${trigger.ref}: ${picked.reason}.`);
      continue;
    }
    if (heldInfo?.outcome !== undefined && picked.index !== heldInfo.outcome) {
      hasCallError = true;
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
    const blocked = heldInfo
      ? triggerIneligibleReason(trigger, draft, {
          checkWhen: false,
          checkNotHeld: false,
          outcomeIndex: picked.index,
        })
      : triggerIneligibleReason(trigger, draft, {
          allowDropped: true,
          outcomeIndex: picked.index,
        });
    if (blocked !== undefined) {
      if (heldInfo) {
        // Kernel-skipped held event omits `basis` to distinguish it from a host denial (`happened: false`).
        draft.push({
          type: "trigger",
          trigger: trigger.ref,
          ...triggerOwnerMeta(trigger),
          status: "dropped",
        });
        lines.push(`Skipped held event ${trigger.ref}: ${blocked}.`);
      } else {
        lines.push(`Refused held ${trigger.ref}: ${blocked}.`);
      }
      continue;
    }

    const storyTurn = heldInfo ? heldInfo.turn : followUpTurn!;
    const basis =
      heldInfo?.basis ??
      (storyTurn < draft.turn
        ? { by: "host" as const, turn: storyTurn }
        : { by: "host" as const });
    const res = executeTriggerOutcome(trigger, picked.index, draft, random, {
      basis,
      allowDropped: !heldInfo,
      checkWhen: false,
      checkNotHeld: !heldInfo,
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
          recordNextStep(trigger, storyTurn);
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
      hasCallError = true;
      lines.push('Refused event entry: needs "event" (string).');
      continue;
    }
    const resolved = resolveEventTrigger(entry.event, allEvents);
    if (!resolved.ok) {
      hasCallError = true;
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
      hasCallError = true;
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

  if (strict && hasCallError) {
    return invalid(
      [...lines, "Fix the errors above and call settle again."].join("\n"),
    );
  }
  if (strict) {
    outerDraft.absorb(draft);
    for (const ref of deniedFollowUps) outerDenied.add(ref);
  }

  let speechAssigned: ReadonlyMap<number, string> = new Map();
  if (speechOpts?.speechAlreadyDelivered) {
    if (rawSpeech !== undefined && rawSpeech.length > 0) {
      lines.push(
        "Speech was already settled this turn; use hear to let someone overhear spoken lines.",
      );
    }
  } else if (checkedSpeech) {
    if (checkedSpeech.formatError) lines.push(checkedSpeech.formatError);
    else {
      lines.push(...checkedSpeech.lines);
      speechAssigned = checkedSpeech.assigned;
    }
  }

  for (const { step, turn, afterSentence } of unlockedFromHeld) {
    if (
      !outerDenied.has(step.ref) &&
      triggerIneligibleReason(step, outerDraft, { allowDropped: true }) ===
        undefined
    ) {
      const seq = afterSentence
        ? ` (${formatAfterStepClause(afterSentence, `turn ${turn}`)})`
        : "";
      lines.push(
        `Next step ${step.ref} (${oneLine(step.name, 80)}, step ${step.step!.index}/${step.step!.count}: "${oneLine(step.event ?? "", 300)}") is now unlocked; if the turn ${turn} story already showed it happening too${seq}, report it with settle under "held".`,
      );
    }
  }

  return {
    text: lines.join("\n") || "Settled: none.",
    valid: true,
    speechAssigned,
  };
}
