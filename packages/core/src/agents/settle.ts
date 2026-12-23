/** Host `settle` tool: confirms held events first, then settles new events for this turn. */
import {
  formatAfterStepClause,
  formatEventCases,
  oneLine,
} from "../context/index.js";
import { cmpRef, type Draft, type MoveApplied } from "../state/index.js";
import {
  executeTriggerOutcome,
  isEventTrigger,
  runConditionTriggers,
  triggerIneligibleReason,
  triggerOwnerMeta,
} from "../triggers/index.js";
import type { Json, TriggerItem } from "../types.js";
import { isRecord, toJson } from "../values.js";
import { validateSettleSpeech, type TurnSpeechItem } from "./acts.js";
import type { ReplyCall } from "./loop.js";

/** Resolves a full trigger ref or unique bare trigger id among event triggers. */
export function resolveEventTrigger(
  raw: string,
  allEvents: ReadonlyMap<string, TriggerItem>,
):
  | { readonly ok: true; readonly trigger: TriggerItem }
  | { readonly ok: false; readonly reason: string } {
  const text = raw.trim();
  // The list shows "- ref [secret]: sentence", and models copy the whole line.
  const name = /^(?:- )?(\S+?)(?=:| \[|$)/.exec(text)?.[1] ?? text;
  const direct = allEvents.get(name);
  if (direct) return { ok: true, trigger: direct };
  const all = [...allEvents.values()].sort((a, b) => cmpRef(a.ref, b.ref));
  const bySentence = all.filter((t) => t.event?.trim() === text);
  const found =
    bySentence.length > 0 ? bySentence : all.filter((t) => t.id === name);
  if (found.length === 1) return { ok: true, trigger: found[0]! };
  if (found.length > 1) {
    return {
      ok: false,
      reason: `event "${oneLine(name, 80)}" is ambiguous; use a full ref: ${found.map((t) => t.ref).join(", ")}`,
    };
  }
  return { ok: false, reason: `unknown event "${oneLine(name, 80)}"` };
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

export function handleSettle(
  input: Json,
  outerDraft: Draft,
  random: () => number,
  outerDenied: Set<string> = new Set(),
  speechOpts?: {
    readonly strictFirstSettle: boolean;
    readonly items: readonly TurnSpeechItem[];
    readonly players: ReadonlySet<string>;
  },
  moves: readonly ReplyCall[] = [],
): {
  readonly moved: ReadonlyMap<ReplyCall, MoveApplied>;
  readonly text: string;
  readonly ok: boolean;
  readonly hasErrors: boolean;
  readonly speechAssigned: ReadonlyMap<number, string>;
} {
  const fail = (text: string) => ({
    text,
    ok: false,
    moved: new Map<ReplyCall, MoveApplied>(),
    hasErrors: true,
    speechAssigned: new Map<number, string>(),
  });
  if (!isRecord(input)) return fail("Error: settle input must be an object.");
  const { held: rawHeld, events: rawEvents, speech: rawSpeech } = input;
  if (rawHeld !== undefined && !Array.isArray(rawHeld))
    return fail('Error: "held" must be a list.');
  if (rawEvents !== undefined && !Array.isArray(rawEvents))
    return fail('Error: "events" must be a list.');

  const strict = speechOpts?.strictFirstSettle === true;
  const draft = strict ? outerDraft.fork() : outerDraft;
  const deniedFollowUps = strict ? new Set(outerDenied) : outerDenied;
  const lines: string[] = [];
  const errors: string[] = [];
  const refuse = (line: string) => {
    errors.push(line);
    lines.push(line);
  };

  const allEvents = new Map<string, TriggerItem>();
  for (const item of draft.library.triggers.values()) {
    if (isEventTrigger(item)) allEvents.set(item.ref, item);
  }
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
  for (const entry of rawHeld ?? []) {
    if (
      !isRecord(entry) ||
      typeof entry.event !== "string" ||
      typeof entry.happened !== "boolean"
    ) {
      refuse(
        'Refused held entry: needs "event" (string) and "happened" (boolean).',
      );
      continue;
    }
    const resolved = resolveEventTrigger(entry.event, allEvents);
    if (!resolved.ok) {
      refuse(`Refused held: ${resolved.reason}.`);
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
      refuse(`Refused held ${trigger.ref}: ${picked.reason}.`);
      continue;
    }
    if (heldInfo?.outcome !== undefined && picked.index !== heldInfo.outcome) {
      const heldOutcome = trigger.outcomes[heldInfo.outcome];
      const heldLabel = heldOutcome?.if
        ? `case ${heldInfo.outcome + 1} ("${oneLine(heldOutcome.if, 80)}")`
        : `case ${heldInfo.outcome + 1}`;
      refuse(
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
  const settleEvent = (
    trigger: TriggerItem,
    index: number,
    because: string,
  ) => {
    const res = executeTriggerOutcome(trigger, index, draft, random, {
      basis: { by: "host", ...(because ? { because } : {}) },
      allowDropped: true,
      checkWhen: false,
    });
    if (res !== "fired") return;
    if (trigger.step) {
      const { index, count } = trigger.step;
      const progress =
        index === count ? " — completed" : `, step ${index}/${count}`;
      lines.push(
        `Settled ${trigger.ref} (${oneLine(trigger.name, 80)}${progress}).`,
      );
    } else {
      const outcome = trigger.outcomes[index]!;
      const label = outcome.if ? ` (${oneLine(outcome.if, 80)})` : "";
      lines.push(`Settled ${trigger.ref}${label}.`);
    }
    runConditionTriggers(draft, random);
  };

  type Picked = ReturnType<typeof resolveOutcomeCase>;
  const blockedReason = (trigger: TriggerItem, picked: Picked, on: Draft) =>
    triggerIneligibleReason(trigger, on, {
      allowDropped: true,
      outcomeIndex: picked.ok ? picked.index : undefined,
    });
  /** Refused events that wait for a condition. `line` is where the refusal stands. */
  const blocked = new Map<
    TriggerItem,
    { readonly picked: Picked; readonly because: string; readonly line: number }
  >();
  const seenEvents = new Set<string>();
  for (const entry of rawEvents ?? []) {
    if (!isRecord(entry) || typeof entry.event !== "string") {
      refuse('Refused event entry: needs "event" (string).');
      continue;
    }
    // Left out, the entry itself says so; any other value may mean no.
    if (entry.happened !== undefined && typeof entry.happened !== "boolean") {
      refuse(
        `Refused ${oneLine(entry.event, 80)}: "happened" must be true or false.`,
      );
      continue;
    }
    // Models list events only to say that they did not happen.
    if (entry.happened === false) {
      lines.push(
        `Noted: ${oneLine(entry.event, 80)} did not happen this turn.`,
      );
      continue;
    }
    const resolved = resolveEventTrigger(entry.event, allEvents);
    if (!resolved.ok) {
      refuse(`Refused: ${resolved.reason}.`);
      continue;
    }
    const trigger = resolved.trigger;
    if (seenEvents.has(trigger.ref)) continue;
    seenEvents.add(trigger.ref);

    const because =
      typeof entry.because === "string" ? oneLine(entry.because, 300) : "";
    const picked = resolveOutcomeCase(entry.case, trigger);
    const reason = blockedReason(trigger, picked, draft);
    if (reason !== undefined) {
      if (trigger.when)
        blocked.set(trigger, { picked, because, line: lines.length });
      lines.push(`Refused ${trigger.ref}: ${reason}.`);
    } else if (!picked.ok) refuse(`Refused ${trigger.ref}: ${picked.reason}.`);
    else settleEvent(trigger, picked.index, because);
  }

  // Keep a walk only as far as the last event it made possible.
  const moved = new Map<ReplyCall, MoveApplied>();
  const tried = new Map<ReplyCall, MoveApplied>();
  let walk = draft;
  let waiting = [...blocked];
  for (const move of strict && errors.length > 0 ? [] : moves) {
    if (walk === draft) {
      // What became possible without a walk is no reason for one.
      waiting = [...blocked].filter(
        ([trigger, { picked }]) =>
          picked.ok && blockedReason(trigger, picked, draft) !== undefined,
      );
      if (waiting.length === 0) break;
      walk = draft.fork();
    }
    const input = toJson(move.call.input);
    if (!input.ok) continue;
    const result = walk.move({ kind: "host" }, input.value);
    if (typeof result === "string" || result.note) continue;
    tried.set(move, result);
    runConditionTriggers(walk, random);
    for (const [trigger, { picked, because, line }] of waiting) {
      if (!picked.ok || blockedReason(trigger, picked, walk) !== undefined)
        continue;
      if (walk !== draft) {
        draft.absorb(walk);
        walk = draft;
        for (const [call, applied] of tried) moved.set(call, applied);
        tried.clear();
      }
      lines[line] = "";
      blocked.delete(trigger);
      settleEvent(trigger, picked.index, because);
    }
  }
  // The walk may have changed why the others cannot happen.
  if (moved.size > 0)
    for (const [trigger, { picked, line }] of blocked) {
      const reason = blockedReason(trigger, picked, draft);
      lines[line] = `Refused ${trigger.ref}: ${
        reason ??
        (picked.ok
          ? "it became possible only after the other events here; settle it again if it happened"
          : picked.reason)
      }.`;
      if (reason === undefined && !picked.ok) errors.push(lines[line]);
    }

  let speechAssigned: ReadonlyMap<number, string> = new Map();
  if (speechOpts && rawSpeech !== undefined && rawSpeech !== null) {
    if (!Array.isArray(rawSpeech))
      refuse('Refused speech: "speech" must be a list.');
    else
      speechAssigned = validateSettleSpeech(
        rawSpeech,
        speechOpts.items,
        draft.library,
        speechOpts.players,
        lines,
        refuse,
      );
  }

  if (strict && errors.length > 0) {
    // Not what would have been settled: none of it was.
    return fail(
      [
        ...errors,
        "Nothing was settled. Fix the errors above and call settle again with everything that belongs in it, not only the corrections.",
      ].join("\n"),
    );
  }
  if (strict) {
    outerDraft.absorb(draft);
    for (const ref of deniedFollowUps) outerDenied.add(ref);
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
    text:
      lines.length === 0 && !rawHeld?.length && !rawEvents?.length
        ? "Settled: none."
        : lines.filter((line) => line !== "").join("\n"),
    ok: true,
    moved,
    // Wider than `errors`: an entry refused for its place or its time may be corrected too.
    hasErrors: lines.some((line) => line.startsWith("Refused")),
    speechAssigned,
  };
}
