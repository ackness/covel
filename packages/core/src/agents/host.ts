/** Host agent turn: turn-start triggers, settle-first, kernel tools, call runtimes, <choices>. */
import {
  buildHostMessages,
  formatHostFollowUp,
  oneLine,
  uniqueForbids,
} from "../context/index.js";
import { parseCreated, resolveHolder, resolvePlace } from "../items/index.js";
import {
  cmpRef,
  formatUnresolved,
  lateTriggerGives,
  type Draft,
  type GameState,
  type MoveApplied,
} from "../state/index.js";
import {
  activeForbidTriggers,
  eligibleEventTriggers,
  findMatchingEffectGives,
  findMatchingGiveEvents,
  hasEffectFields,
  heldEventTriggers,
  isEventTrigger,
  isPrevTurnLateFired,
  runConditionTriggers,
  runHeldNonEventTriggers,
  sameGiveRoute,
  triggerOwnerMeta,
  type EffectGiveMatch,
  type GiveEventMatch,
} from "../triggers/index.js";
import {
  NONE,
  type DecisionModel,
  type Item,
  type Json,
  type Library,
  type Model,
  type ModelMessage,
  type ModelTool,
  type ModelToolCall,
  type PlayerAction,
  type TurnProgress,
} from "../types.js";
import { isRecord, MAX_THING_COUNT, toJson } from "../values.js";
import { activePlayerSet, createTurnMinds, hasMind } from "./acts.js";
import {
  runtimeToModelTool,
  selectInitialRuntimes,
  type RuntimeEnv,
  type RuntimeRegistry,
} from "./runtimes.js";
import { invokeCallRuntime } from "./runtime.js";
import {
  abortError,
  callModel,
  DEFAULT_LIMITS,
  type CallBudget,
} from "./budget.js";
import { parseChoices, storySoFar } from "./choices.js";
import { handleLook } from "./look.js";
import { runAgentLoop, type ReplyCall } from "./loop.js";
import { WRITE_PLAN_REQUEST } from "./prompts.js";
import {
  applyChangeTool,
  buildGiveTool,
  buildSettleTool,
  HEAR_TOOL,
  HOST_TOOLS,
  MOVE_TOOL,
  SPEAK_TOOL,
  withoutId,
  WRITE_PLAN_TOOL,
} from "./schemas.js";
import { handleSettle } from "./settle.js";

const HOST_MAX_STEPS = 12;

export interface HostTurnOptions {
  readonly baseLibrary: Library;
  readonly state: GameState;
  readonly draft: Draft;
  readonly language: string;
  readonly actions: readonly PlayerAction[];
  readonly model: Model;
  readonly judge?: Model | DecisionModel;
  readonly askCounts?: Map<string, number>;
  readonly random: () => number;
  readonly runtimeRegistry: RuntimeRegistry;
  readonly budget: CallBudget;
  readonly signal: AbortSignal;
  readonly codeMs: number;
  readonly settleMs?: number;
  readonly actsMs?: number;
  readonly opening?: { readonly startItem: Item; readonly playerLine?: string };
  readonly onProgress?: (progress: TurnProgress) => void;
}

/** Exempt from the general settle check. Speak and hear have their own stricter check. */
const BEFORE_SETTLED = new Set(["settle", "look", "speak", "hear", "plan"]);

function formatGiveRefusal(matches: readonly GiveEventMatch[]): string {
  const parts = matches.map(({ trigger, kind }) => {
    const label = `${trigger.ref} ("${oneLine(trigger.event!, 200)}")`;
    switch (kind) {
      case "eligible":
        return `${label} (not settled yet — report it with settle if it happened)`;
      case "notYet":
        return `${label} (cannot happen yet — its condition does not hold)`;
      case "held":
        return `${label} (held from an earlier turn — confirm it with settle under "held" first)`;
      case "fired":
        return `${label} (already took effect this turn — do not record its transfer again)`;
      case "missed":
        return `${label} (chance draw missed this turn — do not record its transfer manually)`;
      case "refused":
        return `${label} (already refused this turn — do not record its transfer separately)`;
    }
  });
  return `Refused: this transfer belongs to event ${parts.join("; ")}. If this transfer is genuinely separate from it, repeat the same give with apart: true.`;
}

function formatEffectGiveRefusal(matches: readonly EffectGiveMatch[]): string {
  const parts = matches.map((m) =>
    m.kind === "effect"
      ? `${m.item.ref} (${oneLine(m.item.name)}${m.sentence ? `: "${oneLine(m.sentence, 300)}"` : ""})`
      : `${m.item.ref} (${oneLine(m.item.name)}, via trigger ${m.trigger.ref})`,
  );
  return `Refused: this transfer belongs to ${parts.join("; ")}, which is carried out by rules or a button the player clicks — do not record it with give. If this transfer is genuinely separate from it, repeat the same give with apart: true.`;
}

function handleGive(input: Json, draft: Draft): string {
  if (!isRecord(input)) return "Error: give input must be an object.";
  if (input.apart !== undefined && typeof input.apart !== "boolean")
    return 'Error: "apart" must be true or false.';
  const apart = input.apart === true;
  const request =
    (!Object.hasOwn(input, "gives") || input.gives === undefined) &&
    typeof input.thing === "string"
      ? { gives: [input], why: input.why }
      : input;

  const prepared = draft.prepareGive({ kind: "host" }, request);
  if (typeof prepared === "string") return `Refused: ${prepared}`;

  const matched = findMatchingGiveEvents(prepared.gives, draft, {
    notYet: true,
  });
  const effectMatched = findMatchingEffectGives(prepared.gives, draft);
  if (!apart) {
    const told = lateTriggerGives(draft.state, draft.turn - 1);
    if (
      prepared.gives.some((g) =>
        told.some((t) => sameGiveRoute(g, t, draft.state)),
      )
    )
      return "Refused: this transfer already took effect after the previous story — only narrate it this turn. If an event genuinely happened again, report it with settle; if this is another transfer, repeat the same give with apart: true.";
    if (matched.length > 0) return formatGiveRefusal(matched);
    if (effectMatched.length > 0) return formatEffectGiveRefusal(effectMatched);
  }

  const res = draft.commitGive({ kind: "host" }, prepared);
  if ("lacking" in res || "checkRefused" in res)
    return `Refused: ${res.reason}`;
  if (res.note) return `No change (${res.note}).`;
  // The judge and the keeper leave these alone now; the host may still report them.
  // `apart` never consumes or drops effects or item steps.
  const open = matched.filter(
    (m) => m.kind === "eligible" || m.kind === "notYet",
  );
  for (const m of open)
    draft.push({
      type: "trigger",
      trigger: m.trigger.ref,
      ...triggerOwnerMeta(m.trigger),
      status: "dropped",
      basis: { by: "host" },
    });
  const note =
    open.length > 0
      ? ` Recorded apart from ${open.map((m) => m.trigger.ref).join(", ")}: settle that only if it happened as well.`
      : "";
  return `Gave: ${res.gives.map((g) => `${g.thing} x${g.count} (${g.from} -> ${g.to})`).join(", ")}.${note}`;
}

function formatMove(res: MoveApplied | string): string {
  if (typeof res === "string") return `Refused: ${res}`;
  const dest = res.to === NONE ? "unknown" : res.to;
  return res.note
    ? `No change: ${res.who} is already at ${dest}.`
    : `Moved ${res.who} to ${dest}.`;
}

function handleCreate(input: Json, draft: Draft): string {
  if (!isRecord(input)) return "Error: created item must be an object.";
  const raw = withoutId(input);
  if (Object.hasOwn(raw, "stock") && raw.stock !== undefined)
    return 'Error: use "at" and "count" instead of "stock" when creating a thing.';
  const type = typeof raw.type === "string" ? raw.type.trim() : undefined;
  let payload: Record<string, Json> = {
    ...raw,
    ...(type !== undefined ? { type } : {}),
  };

  let thingStock: [string, number][] | undefined;
  if (type === "thing") {
    if (typeof raw.at !== "string" || !raw.at.trim())
      return 'Error: creating a thing requires "at" (who holds it or which place it is in).';
    const holder = resolveHolder(draft.library, raw.at, {
      players: draft.state.players,
    });
    if (!holder.ok) return `Error: ${formatUnresolved(holder)}.`;
    const count = raw.count === undefined ? 1 : raw.count;
    if (
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_THING_COUNT
    )
      return `Error: "count" must be a whole number between 1 and ${MAX_THING_COUNT}.`;
    delete payload.at;
    delete payload.count;
    thingStock = [[holder.ref, count]];
  } else if (type === "character" && raw.at !== undefined) {
    if (typeof raw.at !== "string" || !raw.at.trim())
      return 'Error: "at" must be a place name or ref.';
    const place = resolvePlace(draft.library, raw.at, { allowNone: true });
    if (!place.ok) return `Error: ${formatUnresolved(place)}.`;
    if (place.ref === NONE) delete payload.at;
    else payload.at = place.ref;
  }

  const parsed = parseCreated(
    payload,
    (ref) => draft.state.created.has(ref) || draft.library.items.has(ref),
  );
  if (!parsed.ok) return `Error: ${parsed.reason}`;
  let item = parsed.item;
  if (item.about) {
    const target = draft.library.resolve(item.about);
    if (target.ok) item = { ...item, about: target.ref };
  }
  if (item.type === "thing") {
    const stock = thingStock ?? [];
    const created = draft.createThingWithStock({ kind: "host" }, item, stock);
    if (!created.ok) return `Refused: ${created.reason}`;
    const [holder, count] = stock[0] ?? [];
    if (holder && count !== undefined)
      return `Created thing ${item.ref} (${item.name}), ${count} at ${holder}.`;
  } else {
    draft.push({ type: "create", by: { kind: "host" }, item });
  }
  return `Created ${item.type} ${item.ref} (${item.name}).`;
}

async function withFollowUp(
  draft: Draft,
  random: () => number,
  run: () => Promise<string> | string,
  chain = true,
): Promise<string> {
  const beforeIdx = draft.events.length;
  const beforeSecret = new Set(
    [...draft.library.items.values()].filter((i) => i.secret).map((i) => i.ref),
  );
  const beforeEligible = new Set(
    eligibleEventTriggers(draft).map((t) => t.ref),
  );
  const beforeForbids = uniqueForbids(activeForbidTriggers(draft));
  const beforeForbidTexts = new Set(beforeForbids.map((f) => f.text));

  const primary = await run();
  if (chain && draft.events.length > beforeIdx) {
    runConditionTriggers(draft, random);
  }
  const added = draft.events.slice(beforeIdx);
  const newlyEligible = eligibleEventTriggers(draft).filter(
    (t) => !beforeEligible.has(t.ref),
  );
  const afterForbids = uniqueForbids(activeForbidTriggers(draft));
  const afterForbidTexts = new Set(afterForbids.map((f) => f.text));
  const newlyActiveForbids = afterForbids.filter(
    (f) => !beforeForbidTexts.has(f.text),
  );
  const liftedForbids = beforeForbids.filter(
    (f) => !afterForbidTexts.has(f.text),
  );

  const followUp = formatHostFollowUp(
    added,
    {
      newlyEligible,
      newlyActiveForbids,
      liftedForbids,
      newlySecretToPlayer: beforeSecret,
      prevLateFiredRefs: new Set(
        newlyEligible
          .filter((t) => isPrevTurnLateFired(t, draft))
          .map((t) => t.ref),
      ),
    },
    draft.library,
    draft.state,
  );
  if (!primary) return followUp || "Settled: none.";
  return followUp ? `${primary}\n\n${followUp}` : primary;
}

export async function runHostTurn(opts: HostTurnOptions): Promise<{
  readonly story: string;
  readonly choices: readonly string[];
  /** Present when the host asked to bring its notes up to date. Rejects when that fails. */
  readonly writePlan?: (signal: AbortSignal) => Promise<string>;
}> {
  const {
    draft,
    baseLibrary,
    state,
    runtimeRegistry,
    budget,
    signal,
    random,
    onProgress,
  } = opts;

  // Even a held trigger can reveal someone the players did not know yet.
  const itemsAtStart = draft.library.items;
  const pendingReplies: TurnProgress[] = [];

  // Run held non-event spoilers first (without re-checking `when`), then
  // normal turn-start condition triggers before building the host prompt.
  runHeldNonEventTriggers(draft, random);
  runConditionTriggers(draft, random);

  const players = activePlayerSet(draft.state, opts.actions);
  const hasMinds = !opts.opening && hasMind(draft.library, players);
  const minds =
    hasMinds ||
    (!opts.opening && opts.actions.some((a) => a.speech !== undefined))
      ? createTurnMinds({
          draft,
          actions: opts.actions,
          players,
          model: opts.model,
          language: opts.language,
          signal,
          actsMs: opts.actsMs ?? DEFAULT_LIMITS.actsMs,
          hasMinds,
          onSaid: ({ ref, name }, text) => {
            if (!onProgress || signal.aborted) return;
            const reply: TurnProgress = {
              type: "said",
              character: ref,
              name,
              text,
            };
            if (itemsAtStart.get(ref)?.secret) pendingReplies.push(reply);
            else onProgress(reply);
          },
        })
      : undefined;

  const mustSettleFirst =
    !opts.opening &&
    (heldEventTriggers(draft).length > 0 ||
      eligibleEventTriggers(draft).length > 0 ||
      Boolean(minds?.needsSpeechSettle()));

  // When nothing needs settling and all speech recipients are fixed, deliver before step 0.
  const preReplies =
    !mustSettleFirst && hasMinds && minds ? await minds.deliver() : "";

  const {
    messages: initialMessages,
    held,
    events,
  } = buildHostMessages({
    baseLibrary,
    state,
    draft,
    language: opts.language,
    actions: opts.actions,
    opening: opts.opening,
    spokenLines: minds?.spokenLines,
    mindReplies: preReplies || undefined,
  });

  let settleDone = !mustSettleFirst;
  let settleTried = false;
  let settleSucceeded = !mustSettleFirst;
  // Whether the host had a chance to say who the spoken lines were for.
  let speechSettled = false;
  let settleReminded = false;
  // Other calls in this reply cannot account for changes or errors from settle.
  let mustReadSettleStep = -1;
  let planAsked = false;
  const deniedFollowUps = new Set<string>();
  const activeRuntimes = new Set(
    selectInitialRuntimes(baseLibrary, state.recentRuntimes),
  );
  const env: RuntimeEnv = {
    random,
    signal,
    codeMs: opts.codeMs,
    settleMs: opts.settleMs,
    model: opts.model,
    hostBudget: budget,
    judge: opts.judge,
    askCounts: opts.askCounts,
    language: opts.language,
    actions: opts.actions,
  };

  const getTools = (): readonly ModelTool[] => {
    const items = [...draft.library.items.values()];
    const hasThings = items.some((i) => i.type === "thing");
    const hasPlaces = items.some((i) => i.type === "place");
    // Recompute from `draft.library` so newly created typed items expose `settle` in the same turn.
    const hasEvents = [...draft.library.triggers.values()].some(isEventTrigger);
    const showSettle = hasEvents || Boolean(minds?.needsSpeechSettle());
    const settleTool = showSettle
      ? buildSettleTool({
          withSpeech: Boolean(hasMinds && minds && minds.items.length > 0),
          withHeld: held.length > 0,
        })
      : undefined;
    const giveTool = buildGiveTool(hasEvents || hasEffectFields(draft.library));
    const runtimeTools = [...activeRuntimes]
      .map((ref) => {
        const rt = baseLibrary.runtimes.get(ref);
        const name = runtimeRegistry.toolNameOf.get(ref);
        return rt && name ? runtimeToModelTool(rt, name) : undefined;
      })
      .filter((t): t is ModelTool => t !== undefined)
      .sort((a, b) => cmpRef(a.name, b.name));
    return [
      ...HOST_TOOLS,
      ...(hasThings ? [giveTool] : []),
      ...(hasPlaces ? [MOVE_TOOL] : []),
      ...(settleTool ? [settleTool] : []),
      ...(hasMinds ? [SPEAK_TOOL, HEAR_TOOL] : []),
      ...runtimeTools,
    ];
  };

  const runTool = async (
    call: ModelToolCall,
    _signal: AbortSignal,
    step: number,
    calls: readonly ReplyCall[],
  ): Promise<string> => {
    const clean = toJson(call.input);
    if (!clean.ok) return `Error: ${clean.reason}`;
    if (!BEFORE_SETTLED.has(call.name)) {
      if (mustReadSettleStep === step)
        return `Error: not done. Read the answer of settle first, then call ${call.name} again if that is still needed.`;
      if (!settleDone) return `Error: call settle first, then ${call.name}.`;
    }
    if (hasMinds && minds && (call.name === "speak" || call.name === "hear")) {
      if (!settleSucceeded || (!speechSettled && minds.needsSpeechSettle()))
        return `Error: call settle first before using ${call.name}${minds.needsSpeechSettle() ? '; list in "speech" which spoken lines were for whom' : ""}.`;
      return call.name === "speak"
        ? minds.handleSpeak(clean.value)
        : minds.handleHear(clean.value);
    }
    switch (call.name) {
      case "look":
        return handleLook(clean.value, {
          draft,
          state: draft.state,
          registry: runtimeRegistry,
          activeRuntimes,
        });
      case "change":
        return withFollowUp(draft, random, () =>
          applyChangeTool(clean.value, draft, { kind: "host" }),
        );
      case "give":
        return withFollowUp(draft, random, () =>
          handleGive(clean.value, draft),
        );
      case "move":
        return withFollowUp(draft, random, () =>
          formatMove(draft.move({ kind: "host" }, clean.value)),
        );
      case "create":
        return withFollowUp(draft, random, () =>
          handleCreate(clean.value, draft),
        );
      case "plan":
        planAsked = true;
        return "You will be asked for your notes once the story is told.";
      case "settle": {
        const before = draft.events.length;
        const answer = await withFollowUp(
          draft,
          random,
          async () => {
            // An event in here may reveal the first one who can hear them.
            const couldBeHeard = Boolean(minds?.needsSpeechSettle());
            // This settle is the first unanswered call. Keep earlier calls' budget slots.
            const pending = calls.filter((c) => c.text === undefined);
            const res = handleSettle(
              clean.value,
              draft,
              random,
              deniedFollowUps,
              hasMinds && minds
                ? {
                    strictFirstSettle: !settleTried && !settleSucceeded,
                    items: minds.items,
                    players,
                  }
                : undefined,
              pending
                .slice(1, 1 + budget.remaining())
                .filter((c) => c.tool === MOVE_TOOL),
            );
            for (const [move, result] of res.moved) {
              budget.spend();
              move.text = formatMove(result);
            }
            if (res.hasErrors) mustReadSettleStep = step;
            if (!hasMinds || !minds) {
              settleDone = true;
              return res.text;
            }
            if (!res.ok) {
              if (settleTried) settleDone = true;
              settleTried = true;
              return res.text;
            }
            settleTried = true;
            settleDone = true;
            settleSucceeded = true;
            speechSettled ||=
              couldBeHeard ||
              (isRecord(clean.value) && Array.isArray(clean.value.speech));
            const replyBlock = await minds.deliver(res.speechAssigned);
            return replyBlock ? `${res.text}\n\n${replyBlock}` : res.text;
          },
          false,
        );
        if (
          draft.events
            .slice(before)
            .some(
              (e) =>
                e.type !== "heard" &&
                e.type !== "said" &&
                !(
                  e.type === "trigger" &&
                  e.status === "dropped" &&
                  e.basis?.by === "host"
                ),
            )
        )
          mustReadSettleStep = step;
        return answer;
      }
      default: {
        const rt = runtimeRegistry.byToolName.get(call.name);
        if (!rt) return `Error: unknown tool "${call.name}".`;
        return withFollowUp(
          draft,
          random,
          async () => {
            const res = await invokeCallRuntime(
              draft,
              rt,
              { kind: "host" },
              clean.value,
              env,
            );
            return "error" in res
              ? `Error: ${res.error}.`
              : JSON.stringify(res.output);
          },
          false,
        );
      }
    }
  };

  const onText = onProgress
    ? (raw: string) => {
        const text = storySoFar(raw);
        if (!text || signal.aborted) return;
        for (const reply of pendingReplies.splice(0)) {
          onProgress(reply);
          if (signal.aborted) return;
        }
        onProgress({ type: "story", text });
      }
    : undefined;
  const remindToSettle = (): string | undefined => {
    if (settleDone) return undefined;
    if (settleReminded) {
      settleDone = true;
      return undefined;
    }
    settleReminded = true;
    return held.length === 0 &&
      events.length === 0 &&
      minds?.needsSpeechSettle()
      ? 'Before writing the story, call settle first to list in "speech" which numbered lines under "# Spoken lines" were actually spoken aloud (pass an empty list if none were spoken aloud).'
      : `Before writing the story, call settle first to ${held.length > 0 ? "confirm held events and " : ""}report any events that happened (pass empty lists if none happened).`;
  };
  const loopRes = await runAgentLoop({
    model: opts.model,
    initialMessages,
    getTools,
    onText,
    // The first reply may do more than settle; after it, settling can wait no longer.
    getToolChoice: (step) =>
      settleDone ? "auto" : step === 0 ? "required" : { tool: "settle" },
    rankCall: ({ name }) => {
      if (!settleDone && name === "settle") return -1;
      return name === "speak" || name === "hear" ? 1 : 0;
    },
    onSkippedTool: remindToSettle,
    onNoToolCalls: remindToSettle,
    maxSteps: HOST_MAX_STEPS,
    budget,
    signal,
    // Runtimes answer a repeated call from the log themselves, unless it failed.
    // After another move, the same move is the way back.
    dedupeCalls: ({ name }, since) =>
      !runtimeRegistry.byToolName.has(name) &&
      !(name === "move" && since.some(({ tool }) => tool === MOVE_TOOL)),
    runTool,
    report: (p) => draft.problems.push(p),
  });

  let parsed = parseChoices(loopRes.text);
  if (parsed.story.length === 0) {
    if (signal.aborted) throw abortError(signal.reason);
    const retry = await callModel(opts.model, {
      messages: [
        ...loopRes.messages,
        { role: "user", text: "Please write the story for this turn now." },
      ],
      tools: getTools(),
      toolChoice: "none",
      signal,
      ...(onText ? { onText } : {}),
    });
    if (signal.aborted) throw abortError(signal.reason);
    parsed = parseChoices(retry.text);
    if (parsed.story.length === 0)
      throw new Error("Host returned an empty story");
  }

  if (!planAsked) return parsed;
  const messages: readonly ModelMessage[] = [
    ...loopRes.messages,
    { role: "assistant", text: parsed.story, toolCalls: [] },
    { role: "user", text: WRITE_PLAN_REQUEST },
  ];
  const tools = getTools().map((t) =>
    t.name === "plan" ? WRITE_PLAN_TOOL : t,
  );
  return {
    ...parsed,
    async writePlan(planSignal) {
      const reply = await callModel(opts.model, {
        messages,
        tools,
        toolChoice: { tool: "plan" },
        signal: planSignal,
      });
      const input = reply.toolCalls.find((c) => c.name === "plan")?.input;
      if (!isRecord(input) || typeof input.text !== "string")
        throw new Error('Expected a plan call with a "text" field.');
      return input.text.trim();
    },
  };
}
