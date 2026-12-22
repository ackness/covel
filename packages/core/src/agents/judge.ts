/**
 * Post-story event judge: checks eligible event triggers that the host did not
 * settle, using either a language model (`verdict` tool) or a DecisionModel
 * (`decide`), then executes the unified verdicts through the shared trigger engine.
 */
import { neutralizeTags, oneLine } from "../context/index.js";
import {
  cmpRef,
  errorMessage,
  type Draft,
  type GameState,
  type StoryTurn,
} from "../state/index.js";
import {
  eligibleEventTriggers,
  executeTriggerOutcome,
  isPrevTurnLateFired,
  runConditionTriggers,
  triggerIneligibleReason,
  triggerSpoils,
} from "../triggers/index.js";
import type {
  DecisionAnswer,
  DecisionModel,
  DecisionQuestion,
  EventBasis,
  Library,
  Model,
  ModelMessage,
  PlayerAction,
  TriggerItem,
} from "../types.js";
import { isRecord, parsePositiveInt, toJson } from "../values.js";
import { createCallBudget, withSignal, type CallBudget } from "./budget.js";
import { runAgentLoop } from "./loop.js";
import { judgeRules } from "./prompts.js";
import { VERDICT_TOOL } from "./schemas.js";
import { resolveOutcomeCase } from "./settle.js";

const DEFAULT_DECISION_THRESHOLD = 0.8;
const UNSURE_FLOOR = 0.5;
const EARLIER_BUDGET = 4_000;
const JUDGE_MAX_ATTEMPTS = 2;
/** Reserve enough settle calls for the keeper (and its correction round). */
const JUDGE_FOLLOWUP_RESERVE = 4;

type JudgeVerdict =
  | {
      readonly trigger: TriggerItem;
      readonly kind: "yes";
      readonly outcome: number;
      readonly basis: EventBasis;
    }
  | { readonly trigger: TriggerItem; readonly kind: "no" }
  | {
      readonly trigger: TriggerItem;
      readonly kind: "unsure";
      readonly basis: EventBasis;
    };

interface JudgeStoryOptions {
  readonly turnDraft: Draft;
  readonly story: StoryTurn;
  readonly model: Model | DecisionModel;
  readonly random: () => number;
  readonly budget: CallBudget;
  readonly signal: AbortSignal;
}

/** Splits story text into 1-based non-empty paragraphs for LLM citation checks. */
export function splitParagraphs(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const byBlank = trimmed
    .split(/\r?\n\s*\r?\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (byBlank.length > 1) return byBlank;
  return trimmed
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function buildEarlierSummaries(state: GameState, beforeTurn: number): string {
  const lines: string[] = [];
  for (const s of state.stories) {
    if (s.turn >= beforeTurn) continue;
    const summary = state.summaries.get(s.turn)?.trim();
    if (summary) lines.push(`Turn ${s.turn}: ${summary}`);
  }
  if (lines.length === 0) return "(the game begins)";
  // Keep the most recent summaries within budget when games grow long.
  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const extra = line.length + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && used + extra > EARLIER_BUDGET) break;
    kept.unshift(line);
    used += extra;
  }
  return kept.join("\n");
}

function formatPlayerWords(
  actions: readonly PlayerAction[],
  library: Library,
): string {
  const lines = actions
    .filter((a) => a.text.trim().length > 0)
    .map((a) => {
      const text = a.text.trim();
      if (!a.character) return text;
      const ch = library.items.get(a.character);
      return ch ? `${ch.name}: ${text}` : text;
    });
  return lines.length > 0 ? lines.join("\n") : "(opening turn)";
}

/**
 * If `trigger` is a step whose previous step fired during `storyTurn` (not from
 * confirming an earlier turn's held event), returns that previous step's sentence
 * so the judge requires this step to happen after it as a separate event.
 */
function prevStepInSameTurn(
  trigger: TriggerItem,
  draft: Draft,
  storyTurn: number,
): string | undefined {
  const afterRef = trigger.step?.after;
  if (!afterRef) return undefined;
  const prev = draft.triggerStatus(afterRef).handled;
  if (
    prev?.turn === storyTurn &&
    prev.status === "fired" &&
    !prev.fromEarlierTurn
  ) {
    return draft.library.triggers.get(afterRef)?.event;
  }
  return undefined;
}

function buildLlmJudgeMessages(params: {
  readonly earlier: string;
  readonly playerWords: string;
  readonly storyTurn: number;
  readonly paragraphs: readonly string[];
  readonly events: readonly TriggerItem[];
  readonly afterSentences: ReadonlyMap<string, string>;
}): readonly ModelMessage[] {
  const storyBody = params.paragraphs
    .map((p, i) => `[${i + 1}] ${neutralizeTags(p)}`)
    .join("\n\n");
  const eventLines = params.events.map((t, i) => {
    const after = params.afterSentences.get(t.ref);
    const seqNote = after
      ? ` (must happen AFTER "${oneLine(after, 300)}" in this story, and as a separate event)`
      : "";
    const head = `${i + 1}. ${oneLine(t.event ?? "", 300)}${seqNote}`;
    if (t.outcomes.length <= 1) return head;
    const cases = t.outcomes
      .map((o, c) => `   ${c + 1}. ${oneLine(o.if ?? "", 120)}`)
      .join("\n");
    return `${head}\n   Cases:\n${cases}`;
  });
  const user = [
    `# Earlier turns\n${neutralizeTags(params.earlier)}`,
    `# Players' words\n${neutralizeTags(params.playerWords)}`,
    `# Story\n<story turn="${params.storyTurn}">\n${storyBody}\n</story>`,
    `# Events\n${eventLines.join("\n")}`,
  ].join("\n\n");
  return [
    { role: "system", text: judgeRules() },
    { role: "user", text: user },
  ];
}

function extractLlmVerdictEntries(
  input: unknown,
  eventCount: number,
):
  | {
      readonly ok: true;
      readonly entries: readonly Readonly<Record<string, unknown>>[];
    }
  | { readonly ok: false; readonly reason: string } {
  const clean = toJson(input);
  if (!clean.ok || !isRecord(clean.value)) {
    return { ok: false, reason: "verdict input must be a JSON object" };
  }
  const rawList = clean.value.verdicts;
  if (!Array.isArray(rawList)) {
    return {
      ok: false,
      reason: '"verdicts" must be a JSON array of objects, not a string',
    };
  }
  const entries = rawList.filter(
    (item): item is Readonly<Record<string, unknown>> => {
      if (!isRecord(item)) return false;
      const eventNum = parsePositiveInt(item.event);
      return (
        eventNum !== undefined &&
        eventNum <= eventCount &&
        typeof item.answer === "string"
      );
    },
  );
  if (rawList.length > 0 && entries.length === 0) {
    return {
      ok: false,
      reason:
        'no readable entries in "verdicts"; each entry must be an object with "event" and "answer"',
    };
  }
  return { ok: true, entries };
}

function resolveLlmVerdicts(
  rawEntries: readonly Readonly<Record<string, unknown>>[],
  events: readonly TriggerItem[],
  paragraphCount: number,
): readonly JudgeVerdict[] {
  const byIndex = new Map<number, JudgeVerdict>();
  for (const entry of rawEntries) {
    const eventNum = parsePositiveInt(entry.event);
    if (eventNum === undefined || eventNum > events.length) continue;
    const idx = eventNum - 1;
    const trigger = events[idx]!;
    const verdict = parseSingleLlmEntry(entry, trigger, paragraphCount);
    const prev = byIndex.get(idx);
    if (prev) {
      // Conflicting duplicate answers for the same event fall back to unsure.
      const same =
        prev.kind === verdict.kind &&
        (prev.kind !== "yes" ||
          (verdict.kind === "yes" && prev.outcome === verdict.outcome));
      if (!same) {
        byIndex.set(idx, {
          trigger,
          kind: "unsure",
          basis: { by: "judge" },
        });
      }
      continue;
    }
    byIndex.set(idx, verdict);
  }

  return events.map(
    (trigger, idx): JudgeVerdict =>
      byIndex.get(idx) ?? { trigger, kind: "unsure", basis: { by: "judge" } },
  );
}

function parseSingleLlmEntry(
  entry: Readonly<Record<string, unknown>>,
  trigger: TriggerItem,
  paragraphCount: number,
): JudgeVerdict {
  const answer =
    typeof entry.answer === "string" ? entry.answer.trim().toLowerCase() : "";
  if (answer === "no") return { trigger, kind: "no" };
  if (answer !== "yes") {
    return { trigger, kind: "unsure", basis: { by: "judge" } };
  }

  const paragraph = parsePositiveInt(entry.paragraph);
  if (paragraph === undefined || paragraph > paragraphCount) {
    return { trigger, kind: "unsure", basis: { by: "judge" } };
  }

  if (trigger.outcomes.length > 1) {
    const picked = resolveOutcomeCase(
      entry.case as Parameters<typeof resolveOutcomeCase>[0],
      trigger,
    );
    if (!picked.ok) {
      return { trigger, kind: "unsure", basis: { by: "judge" } };
    }
    return {
      trigger,
      kind: "yes",
      outcome: picked.index,
      basis: { by: "judge", paragraph },
    };
  }

  return {
    trigger,
    kind: "yes",
    outcome: 0,
    basis: { by: "judge", paragraph },
  };
}

function readProbability(ans: DecisionAnswer | undefined): number | undefined {
  return ans?.kind === "boolean" &&
    typeof ans.probability === "number" &&
    Number.isFinite(ans.probability) &&
    ans.probability >= 0 &&
    ans.probability <= 1
    ? ans.probability
    : undefined;
}

function parseDecisionVerdicts(
  events: readonly TriggerItem[],
  answers: Readonly<Record<string, DecisionAnswer | undefined>>,
  threshold: number,
): JudgeVerdict[] {
  return events.map((trigger, i): JudgeVerdict => {
    if (trigger.outcomes.length <= 1) {
      const p = readProbability(answers[`e${i}`]);
      if (p === undefined) {
        return { trigger, kind: "unsure", basis: { by: "judge" } };
      }
      if (p >= threshold) {
        return {
          trigger,
          kind: "yes",
          outcome: 0,
          basis: { by: "judge", probability: p },
        };
      }
      if (p >= UNSURE_FLOOR) {
        return {
          trigger,
          kind: "unsure",
          basis: { by: "judge", probability: p },
        };
      }
      return { trigger, kind: "no" };
    }

    const pick = answers[`e${i}_pick`];
    const probs = trigger.outcomes.map((_, c) =>
      readProbability(answers[`e${i}_c${c}`]),
    );
    if (!pick || pick.kind !== "choice") {
      return { trigger, kind: "unsure", basis: { by: "judge" } };
    }
    if (pick.choice === "none") {
      if (probs.some((p) => p === undefined)) {
        return { trigger, kind: "unsure", basis: { by: "judge" } };
      }
      const maxProb = Math.max(...(probs as number[]));
      if (maxProb >= UNSURE_FLOOR) {
        return {
          trigger,
          kind: "unsure",
          basis: { by: "judge", probability: maxProb },
        };
      }
      return { trigger, kind: "no" };
    }

    const idx = trigger.outcomes.findIndex(
      (_, c) => `case_${c + 1}` === pick.choice,
    );
    if (idx < 0) {
      return { trigger, kind: "unsure", basis: { by: "judge" } };
    }
    const chosenProb = probs[idx];
    if (chosenProb === undefined) {
      return { trigger, kind: "unsure", basis: { by: "judge" } };
    }
    if (chosenProb >= threshold) {
      return {
        trigger,
        kind: "yes",
        outcome: idx,
        basis: { by: "judge", probability: chosenProb },
      };
    }
    return {
      trigger,
      kind: "unsure",
      basis: { by: "judge", probability: chosenProb },
    };
  });
}

async function askDecisionJudge(params: {
  readonly model: DecisionModel;
  readonly earlier: string;
  readonly playerWords: string;
  readonly storyText: string;
  readonly events: readonly TriggerItem[];
  readonly afterSentences: ReadonlyMap<string, string>;
  readonly signal: AbortSignal;
}): Promise<readonly JudgeVerdict[]> {
  const questions: Record<string, DecisionQuestion> = {};
  for (let i = 0; i < params.events.length; i++) {
    const t = params.events[i]!;
    const after = params.afterSentences.get(t.ref);
    if (t.outcomes.length <= 1) {
      questions[`e${i}`] = {
        kind: "boolean",
        text: after
          ? `Did this happen in story_of_this_turn, AFTER "${after}" and as a separate event? ${t.event!}`
          : `Did this happen in story_of_this_turn? ${t.event!}`,
      };
    } else {
      for (let c = 0; c < t.outcomes.length; c++) {
        questions[`e${i}_c${c}`] = {
          kind: "boolean",
          text: `Did this happen in story_of_this_turn? ${t.event!} (${t.outcomes[c]!.if!})`,
        };
      }
      questions[`e${i}_pick`] = {
        kind: "choice",
        text: `Which outcome happened in story_of_this_turn for: ${t.event!}`,
        options: {
          none: "It did not happen in story_of_this_turn",
          ...Object.fromEntries(
            t.outcomes.map((o, c) => [`case_${c + 1}`, o.if!]),
          ),
        },
      };
    }
  }

  const reply = await withSignal(
    Promise.resolve().then(() =>
      params.model.decide({
        state: {
          earlier: params.earlier,
          player_words: params.playerWords,
          story_of_this_turn: params.storyText,
        },
        questions,
        signal: params.signal,
      }),
    ),
    params.signal,
  );
  const threshold = params.model.threshold ?? DEFAULT_DECISION_THRESHOLD;
  return parseDecisionVerdicts(params.events, reply.answers ?? {}, threshold);
}

async function askLlmJudge(params: {
  readonly model: Model;
  readonly earlier: string;
  readonly playerWords: string;
  readonly story: StoryTurn;
  readonly events: readonly TriggerItem[];
  readonly afterSentences: ReadonlyMap<string, string>;
  readonly signal: AbortSignal;
  readonly draft: Draft;
}): Promise<readonly JudgeVerdict[] | undefined> {
  const paragraphs = splitParagraphs(params.story.text);
  const initialMessages = buildLlmJudgeMessages({
    earlier: params.earlier,
    playerWords: params.playerWords,
    storyTurn: params.story.turn,
    paragraphs,
    events: params.events,
    afterSentences: params.afterSentences,
  });

  let parsed: readonly JudgeVerdict[] | undefined;
  let attempts = 0;
  let activeStep: number | undefined;
  let stepEntries: Readonly<Record<string, unknown>>[] = [];
  let stepAccepted = false;

  await runAgentLoop({
    model: params.model,
    initialMessages,
    getTools: () => [VERDICT_TOOL],
    getToolChoice: () => ({ tool: "verdict" }),
    // 3 steps allows 1 initial call + 1 retry with forced toolChoice before step maxSteps-1 forces "none".
    maxSteps: JUDGE_MAX_ATTEMPTS + 1,
    // A reply may answer each event in its own call. Reading them costs nothing, and
    // a limit reached halfway would act on half of an answer.
    budget: createCallBudget(Number.MAX_SAFE_INTEGER),
    signal: params.signal,
    runTool: (call, _signal, step) => {
      // All verdict calls in one model reply count as a single attempt and merge together.
      if (step !== activeStep) {
        activeStep = step;
        attempts++;
        stepEntries = [];
        stepAccepted = false;
      }
      const res = extractLlmVerdictEntries(call.input, params.events.length);
      if (res.ok) {
        stepAccepted = true;
        stepEntries.push(...res.entries);
        return "Recorded.";
      }
      if (attempts >= JUDGE_MAX_ATTEMPTS) return `Error: ${res.reason}.`;
      return `Error: ${res.reason}. Call verdict once more with a JSON object containing a verdicts array.`;
    },
    onSkippedTool: () => {
      attempts++;
      if (attempts >= JUDGE_MAX_ATTEMPTS) return undefined;
      return "Call the verdict tool with your answers for each numbered event.";
    },
    shouldStop: () => {
      if (stepAccepted) {
        parsed = resolveLlmVerdicts(
          stepEntries,
          params.events,
          paragraphs.length,
        );
        return true;
      }
      return attempts >= JUDGE_MAX_ATTEMPTS;
    },
    report: (p) => params.draft.problems.push(p),
  });

  return parsed;
}

/**
 * Applies unified judge verdicts to `draft`:
 * 1. `unsure` entries are logged without affecting eligibility.
 * 2. Spoiling `yes` verdicts become `held` for the host to confirm next turn.
 * 3. Remaining `yes` verdicts run `give`-bearing ones first, then non-`give`
 *    ones, each in ref order without re-checking `when`; if any `give` verdict
 *    is refused, all non-`give` verdicts become `held` instead of executing.
 */
export function applyJudgeVerdicts(
  verdicts: readonly JudgeVerdict[],
  draft: Draft,
  random: () => number,
): void {
  const ordered = [...verdicts].sort((a, b) =>
    cmpRef(a.trigger.ref, b.trigger.ref),
  );

  for (const v of ordered) {
    if (v.kind === "unsure") {
      draft.push({
        type: "trigger",
        trigger: v.trigger.ref,
        status: "unsure",
        basis: v.basis,
      });
    }
  }

  const pushHeld = (v: Extract<JudgeVerdict, { kind: "yes" }>): void => {
    if (
      triggerIneligibleReason(v.trigger, draft, {
        checkWhen: false,
        outcomeIndex: v.outcome,
      }) !== undefined
    )
      return;
    const multi = v.trigger.outcomes.length > 1;
    draft.push({
      type: "trigger",
      trigger: v.trigger.ref,
      status: "held",
      ...(multi ? { outcome: v.outcome } : {}),
      basis: v.basis,
    });
  };

  const withGive: Extract<JudgeVerdict, { kind: "yes" }>[] = [];
  const withoutGive: Extract<JudgeVerdict, { kind: "yes" }>[] = [];

  for (const v of ordered) {
    if (v.kind !== "yes") continue;
    const outcome = v.trigger.outcomes[v.outcome];
    if (!outcome) continue;
    if (triggerSpoils(v.trigger, v.outcome, draft)) {
      pushHeld(v);
    } else if (outcome.do.some((a) => a.kind === "give")) {
      withGive.push(v);
    } else {
      withoutGive.push(v);
    }
  }

  let giveRefused = false;
  for (const v of withGive) {
    const res = executeTriggerOutcome(v.trigger, v.outcome, draft, random, {
      basis: v.basis,
      checkWhen: false,
    });
    if (res === "fired") runConditionTriggers(draft, random);
    else if (res === "refused") giveRefused = true;
  }

  for (const v of withoutGive) {
    if (giveRefused) {
      pushHeld(v);
      continue;
    }
    const res = executeTriggerOutcome(v.trigger, v.outcome, draft, random, {
      basis: v.basis,
      checkWhen: false,
    });
    if (res === "fired") runConditionTriggers(draft, random);
  }
}

export async function runJudgeForStory(
  opts: JudgeStoryOptions,
): Promise<{ readonly ok: boolean }> {
  const { turnDraft, story, model, random, budget, signal } = opts;
  let batch = eligibleEventTriggers(turnDraft).filter(
    (t) => !isPrevTurnLateFired(t, turnDraft),
  );
  if (batch.length === 0) return { ok: true };

  if (!budget.spend()) {
    turnDraft.problems.push({
      level: "error",
      message: `Judge had no calls left on turn ${story.turn}`,
    });
    return { ok: false };
  }
  const earlier = buildEarlierSummaries(turnDraft.state, story.turn);
  const playerWords = formatPlayerWords(story.actions, turnDraft.library);
  const asked = new Set<string>();

  try {
    for (;;) {
      for (const t of batch) asked.add(t.ref);
      const afterSentences = new Map<string, string>();
      for (const t of batch) {
        const after = prevStepInSameTurn(t, turnDraft, story.turn);
        if (after) afterSentences.set(t.ref, after);
      }

      const verdicts =
        typeof model === "function"
          ? await askLlmJudge({
              model,
              earlier,
              playerWords,
              story,
              events: batch,
              afterSentences,
              signal,
              draft: turnDraft,
            })
          : await askDecisionJudge({
              model,
              earlier,
              playerWords,
              storyText: story.text,
              events: batch,
              afterSentences,
              signal,
            });
      if (!verdicts) {
        turnDraft.problems.push({
          level: "error",
          message: `Judge gave no valid verdict on turn ${story.turn}`,
        });
        return { ok: false };
      }
      applyJudgeVerdicts(verdicts, turnDraft, random);

      const nextSteps = eligibleEventTriggers(turnDraft).filter(
        (t) =>
          t.step !== undefined &&
          !asked.has(t.ref) &&
          !isPrevTurnLateFired(t, turnDraft),
      );
      if (nextSteps.length === 0) return { ok: true };

      if (budget.remaining() <= JUDGE_FOLLOWUP_RESERVE) {
        // Preserve the keeper's call reserve; the host verifies remaining steps next turn.
        for (const step of nextSteps) {
          turnDraft.push({
            type: "trigger",
            trigger: step.ref,
            status: "held",
          });
        }
        return { ok: true };
      }
      if (!budget.spend()) return { ok: true };
      batch = nextSteps;
    }
  } catch (err) {
    turnDraft.problems.push({
      level: "error",
      message: `Judge failed on turn ${story.turn}: ${errorMessage(err)}`,
    });
    return { ok: false };
  }
}
