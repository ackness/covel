import { z } from "zod";
import { appendOnly, definePlugin, every, fail, kernel, main, stepKey, toFailure, view, type BlockInput, type Ctx, type Place } from "#kernel";
import { activity, requireUnlocked } from "./activity.ts";
import { adjudicationUses, checkAction, type Ruling } from "./adjudicate.ts";
import { after } from "./after.ts";
import { buildCompactedMessages, compactAtSchema, compactBacklog, compactRetry, episodeSummarySchema, isCandidateValid, isCompactDeferred, maybeCompactTalk, MIN_BACKLOG_ENTRIES, MIN_COMPACT_PAIRS, resolveCompactAt, summaryPanelBlocks, uncompactedChars, uncompactedPairCount, type CompactParams, type EpisodeSummary, type ExcerptBounds, type RetryState, type StoredSummary, type SummaryModelParams } from "./compaction.ts";
import { diffFacts, facts } from "./facts.ts";
import { history, talkHistoryMethods, talkState } from "./history.ts";
import { isContextLimit, languageName, messageChars, model, type Message } from "./model.ts";
import { narration } from "./narration.ts";
import { handleOpeningPick, handleOpeningRespond, handleOpeningTakeOver, opening, openingFocusIfAwaiting, openingsSchema, type Opening } from "./opening.ts";
import { plot } from "./plot.ts";
import { review, runTurnHooks, type Passage } from "./review.ts";

export const standardStyleFields = {
  openings: openingsSchema,
  perspective: z.enum(["default", "first", "second", "third", "omniscient"]).default("default").describe("Narrative point of view; default keeps the world's own style").meta({ player: true }),
  length: z.enum(["short", "medium", "long"]).default("medium").describe("Preferred length of each story passage").meta({ player: true }),
  note: z.string().max(400).default("").describe("Optional author's note guiding tone or focus for upcoming passages").meta({ player: true }),
  compactAt: compactAtSchema,
};

export const standardNarratorUses = {
  kernel,
  ...adjudicationUses,
  locks: every(activity),
  model,
  facts: every(facts),
  reviewers: every(review),
  after: every(after),
  plots: every(plot),
};

type Narration = Pick<Ctx<typeof standardNarratorUses>, "use" | "t" | "language" | "signal" | "step"> & { state: RetryState };
type Changes = Record<string, string | null>;

// Nested calls share a step signal, including facts, reviewers and after-hooks.
const narrating = new WeakSet<AbortSignal>();
export async function runNarration(signal: AbortSignal, run: () => Promise<null>) {
  narrating.add(signal);
  try { return await run(); }
  finally { narrating.delete(signal); }
}

export function narrationMethods(id: string) {
  return {
    async continue(_: null, ctx: Pick<Narration, "use" | "signal">) {
      if (narrating.has(ctx.signal)) throw fail("conflict", "Narration is already in progress");
      await requireUnlocked(ctx.use.locks);
      await ctx.use.kernel.handoff({ to: id, data: { reason: "continue" } });
      return null;
    },
  };
}

/** Snapshot writable facts once, even if a shorter prompt needs all facts again. */
export async function collectFacts(ctx: Narration, news: string, before: string) {
  const groups: [string, string][][] = [];
  for (const keeper of ctx.use.facts) groups.push(Object.entries(await keeper.tell({ news, before })));
  return groups;
}

export function factUpdates(ctx: Narration, previous: Changes[], groups: [string, string][][], reset = false, stylePrefix?: string) {
  const { groups: added, gone, changes } = diffFacts(previous, groups, reset);
  const updates = added.map((g) => g.join("\n"));
  const lost = stylePrefix ? gone.filter(([id]) => !id.startsWith(stylePrefix)) : gone;
  if (lost.length) updates.push(ctx.t("gone", { list: lost.map(([, t]) => t.length > 80 ? `${t.slice(0, 80)}...` : t).join(" / ") }));
  return { text: updates.join("\n\n"), changes };
}

const searches = new WeakMap<object, ExcerptBounds>();
export const userMessage = (prompt: string, updates: string): Message =>
  ({ role: "user", text: updates ? `${prompt}\n\n[facts]\n${updates}` : prompt });

const compactModel = (ctx: Narration, compactAt: number, force: boolean, retry: NonNullable<SummaryModelParams["retry"]>): SummaryModelParams => ({
  compactAt, force, signal: ctx.signal, language: ctx.language, t: ctx.t, retry,
  compact: async (messages) => (await ctx.use.model.text({ purpose: "compact", messages })).text,
});

export async function generatePassage(ctx: Narration, options: Pick<CompactParams, "talk" | "stored" | "labels"> & {
  compactAt: number | null;
  pending?: EpisodeSummary | null;
  ruling: Ruling;
  turn: number; news: string; actor?: { id: string; missed: string[] };
  facts: (reset: boolean) => ReturnType<typeof factUpdates>;
}) {
  const { turn, news, ruling, actor, talk, stored, labels, pending } = options;
  const compactAt = await resolveCompactAt(ctx.use.model, options.compactAt, actor ? "actor" : "narrate", ctx.signal);
  const key = stepKey(ctx.signal);
  const bounds: ExcerptBounds = searches.get(key) ?? new Map();
  const historyId = actor ? `actor:${actor.id}` : "narrator";
  const backlogId = `backlog:${actor?.id}`;
  const prior = bounds.get(historyId), priorBacklog = actor && bounds.get(backlogId);
  const paired = !!(prior && priorBacklog && !(prior.exhausted && priorBacklog.exhausted));
  const params = (stream: string, force: boolean) =>
    compactModel(ctx, compactAt, force, { state: ctx.state, stream, turn, bounds, paired, manual: ctx.step.retry });
  const history = { ...params(historyId, Boolean(prior)), talk, stored, labels };
  const backlog = actor && { ...params(backlogId, Boolean(priorBacklog)), entries: actor.missed };
  const armForce = (target: SummaryModelParams | undefined, ready: boolean) => {
    if (target && ready && !target.force && !target.retry?.resume && !bounds.has(target.retry!.stream)) {
      target.force = true;
      target.retry!.resume = "deferred";
    }
  };
  const canResume = () => history.retry?.resume || backlog?.retry?.resume;
  const prepare = (prompt: string, compacted?: EpisodeSummary) => {
    const { text: updates, changes } = options.facts(Boolean(compacted));
    const user = userMessage(prompt, updates);
    // A ruling constrains only this request. Keep the original user message for history and compaction.
    const live = ruling ? {
      ...user,
      text: `${user.text}\n\n[ruling]\nBinding limit (reflect in prose, do not override or quote): ${ruling.outcome} ${ruling.ruling}`.trimEnd(),
    } : user;
    const messages = buildCompactedMessages([...talk, live], compacted ? [...stored, compacted] : stored, {
      prefix: (ep) => ctx.t("summary_prefix", { summary: ep.text }), ack: ctx.t("summary_ack"),
    });
    return { messages, size: messageChars(messages), user, changes, compacted };
  };
  let prompt = news, best: ReturnType<typeof prepare> | undefined;
  const ask = async (rejection?: unknown) => {
    const sent = best?.size ?? Infinity;
    do {
      const usePending = !best && !rejection && !prior && !ctx.step.retry && isCandidateValid(pending, talk, stored, compactAt);
      const episode = usePending ? pending : !best || history.retry?.resume ? await maybeCompactTalk(history) : undefined;
      if (backlog && (!best || backlog.retry?.resume)) {
        const missed = await compactBacklog(backlog);
        if (missed && (!best || missed.length < prompt.length)) prompt = missed;
      }
      // Include framing and re-sent facts. A short opening can cost less than its summary.
      const current = prepare(prompt, best?.compacted);
      const candidate = episode && prepare(prompt, episode);
      best = candidate && candidate.size < current.size ? candidate : current;
    } while ((rejection || paired) && canResume());
    if (best.size >= sent) throw rejection;
    const { messages, user, changes, compacted } = best;
    const { text } = await ctx.use.model.text({ purpose: actor ? "actor" : "narrate", messages, preview: !actor });
    if (!text.trim()) throw fail("unavailable", "The model answered nothing", { retryable: true });
    if (compacted && compacted === pending && (await ctx.state.entry("compactRetry", historyId))) {
      await ctx.state.del("compactRetry", historyId);
    }
    return { text, user, changes, compacted, compactAt };
  };
  try { return await ask(); }
  catch (error) {
    if (ctx.signal.aborted) throw error;
    searches.set(key, bounds);
    if (!isContextLimit(error)) throw error;
    armForce(history, uncompactedPairCount(talk, stored) >= MIN_COMPACT_PAIRS);
    armForce(backlog, Boolean(backlog && backlog.entries.length >= MIN_BACKLOG_ENTRIES));
    if (!canResume()) throw error;
    return ask(error);
  }
}

async function optionalSupportsParallel(ctx: Pick<Narration, "use" | "signal">): Promise<boolean> {
  if (!ctx.use.model.supportsParallelText) return false;
  try {
    return (await ctx.use.model.supportsParallelText(null)) === true;
  } catch (error) {
    if (ctx.signal.aborted || toFailure(error).code === "cancelled") throw error;
    return false;
  }
}

export type SpeculativeCompact = () => Promise<(() => Promise<void>) | undefined>;

export async function finishPassage(
  ctx: Pick<Ctx<typeof standardNarratorUses>, "show" | "emit" | "use">,
  passage: Passage,
  speculative?: SpeculativeCompact,
  ruling?: Ruling,
): Promise<null> {
  await ctx.show({ type: "text", text: passage.story });
  if (ruling) await ctx.show({ type: "text", text: ruling.notice });
  await ctx.emit("narration", "settling");
  const hooks = runTurnHooks(ctx.use.reviewers, ctx.use.after, passage, () => ctx.show({ type: "text", text: { key: "hook_failed" } }));
  if (!speculative) { await hooks; return null; }
  const [hooksResult, settled] = await Promise.allSettled([hooks, speculative()]);
  if (hooksResult.status === "rejected") throw hooksResult.reason;
  if (settled.status === "rejected") throw settled.reason;
  await settled.value?.();
  return null;
}

export const standardNarratorState = {
  // Append-only history preserves provider prompt prefixes; summaries stay append-only so undo restores cleanly.
  ...talkState,
  told: appendOnly(z.record(z.string(), z.string().nullable())),
  compactRetry,
  pendingSummary: episodeSummarySchema.nullable().default(null),
  awaitingOpening: z.boolean().default(false),
};

type BaseSettings = { world?: string; openings: readonly Opening[]; compactAt: number | null };
type StandardSettingsSpec = z.ZodObject<{ openings: typeof openingsSchema; compactAt: typeof compactAtSchema } & z.ZodRawShape, any>;
export type StandardNarratorCtx<G extends StandardSettingsSpec> = Ctx<typeof standardNarratorUses, typeof standardNarratorState, G>;

/** Shared execution loop for single-stream narrators (talk, diffed facts, episode compaction, openings, history, hooks). */
export function defineStandardNarrator<G extends StandardSettingsSpec>(spec: {
  id: string;
  settings: G;
  promptPrefix?: string; hookPrefix?: string;
  compactLabels?: { user?: string; assistant?: string };
  styleDefaults?: Record<string, string>;
  buildSystem?: (ctx: StandardNarratorCtx<G>, language: string) => { role: "system"; text: string };
  extraViews?: (ctx: StandardNarratorCtx<G>) => Promise<{ place: Place; block: BlockInput }[]> | { place: Place; block: BlockInput }[];
}) {
  const systemOf = (ctx: StandardNarratorCtx<G>): { role: "system"; text: string } => {
    // A model follows a language's English name more reliably than its tag.
    const language = languageName(ctx.language);
    if (spec.buildSystem) return spec.buildSystem(ctx, language);
    const { world } = ctx.settings as BaseSettings;
    const rules = ctx.t("rules", { language });
    return { role: "system", text: world ? `${rules}\n\n${world}` : rules };
  };
  const stylePrefix = `${spec.id}/`;

  async function learn(ctx: StandardNarratorCtx<G>, news: string, before: string) {
    for (const keeper of ctx.use.plots) await keeper.settle(null);
    const prevTold = await ctx.state.get("told");
    const facts = await collectFacts(ctx, news, before);
    const updates = (reset: boolean) => {
      const groups = [...facts];
      if (spec.styleDefaults) {
        const prev = new Map(prevTold.flatMap(Object.entries<string | null>));
        const style: [string, string][] = [];
        const settingsObj = ctx.settings as Record<string, unknown>;
        for (const [field, def] of Object.entries(spec.styleDefaults)) {
          const id = `${stylePrefix}${field}`;
          const value = String(settingsObj[field] ?? def);
          const prior = prev.get(id);
          const hadNonDefault = prior !== undefined && prior !== null && prior !== ctx.t(`style_${field}_${def}`);
          if (value !== def || (reset ? hadNonDefault : prev.has(id))) style.push([id, ctx.t(`style_${field}_${value}`)]);
        }
        if (typeof settingsObj.note === "string") {
          const noteId = `${stylePrefix}note`, noteText = settingsObj.note.trim(), prevNote = prev.get(noteId);
          const hadNote = Boolean(prevNote && prevNote !== ctx.t("style_note_clear"));
          if (noteText) style.push([noteId, ctx.t("style_note", { note: noteText })]);
          else if (reset ? hadNote : prev.has(noteId)) style.push([noteId, ctx.t("style_note_clear")]);
        }
        groups.unshift(style);
      }
      return factUpdates(ctx, prevTold, groups, reset, spec.styleDefaults ? stylePrefix : undefined);
    };
    return { facts, updates };
  }

  async function record(ctx: StandardNarratorCtx<G>, user: Message, text: string, changes: Changes) {
    if (Object.keys(changes).length) await ctx.state.append("told", changes);
    await ctx.state.append("talk", user);
    await ctx.state.append("talk", { role: "assistant", text });
  }

  const seed = (ctx: StandardNarratorCtx<G>, chosen: Opening) => runNarration(ctx.signal, async () => {
    await ctx.state.append("talk", systemOf(ctx));
    const news = '[event] {"reason":"start"}';
    const { text, changes } = (await learn(ctx, news, "")).updates(false);
    await record(ctx, userMessage(news, text), chosen.text, changes);
    await ctx.show({ type: "text", text: chosen.text });
    return null;
  });

  async function prepareSpeculativeCompact(ctx: StandardNarratorCtx<G>, nextTalk: readonly Message[], nextStored: readonly StoredSummary[], compactAt: number): Promise<SpeculativeCompact | undefined> {
    // Overlap pre-compaction only when settling turn hooks run alongside it.
    if (!ctx.use.reviewers.length && !ctx.use.after.length) return undefined;
    if (uncompactedPairCount(nextTalk, nextStored) < MIN_COMPACT_PAIRS) return undefined;
    const chars = uncompactedChars(nextTalk, nextStored);
    if (chars < compactAt) return undefined;
    const turn = Math.floor(nextTalk.length / 2);
    const prior = await ctx.state.entry("compactRetry", "narrator");
    if (isCompactDeferred(prior, turn, chars) || !(await optionalSupportsParallel(ctx))) return undefined;
    return async () => {
      let retryWrite: (() => Promise<void>) | undefined;
      const retryState: RetryState = {
        entry: async () => prior,
        put: async (key, stream, value) => { retryWrite = () => ctx.state.put(key, stream, value); },
        del: async (key, stream) => { retryWrite = () => ctx.state.del(key, stream); },
      };
      try {
        const episode = await maybeCompactTalk({
          ...compactModel(ctx, compactAt, false, { state: retryState, stream: "narrator", turn, bounds: new Map(), paired: false }),
          talk: nextTalk, stored: nextStored, labels: spec.compactLabels,
        });
        return async () => {
          if (retryWrite) await retryWrite();
          if (episode) await ctx.state.set("pendingSummary", episode);
        };
      } catch (error) {
        if (ctx.signal.aborted || toFailure(error).code === "cancelled") throw error;
        return undefined;
      }
    };
  }

  const tell = (ctx: StandardNarratorCtx<G>, promptNews: string, hookNews = promptNews) => runNarration(ctx.signal, async () => {
    await ctx.emit("narration", "generating_story");
    const [talk, stored, pending] = await Promise.all([
      ctx.state.get("talk"),
      ctx.state.get("summary"),
      ctx.state.get("pendingSummary"),
    ]);
    const before = talk.at(-1)?.text ?? "";
    if (!talk.length) {
      const system = systemOf(ctx);
      talk.push(system);
      await ctx.state.append("talk", system);
    }
    const { facts, updates } = await learn(ctx, hookNews, before);
    const ruling = await checkAction(ctx, promptNews, before, facts);
    const { text, user, changes, compacted, compactAt } = await generatePassage(ctx, {
      talk, stored, pending, compactAt: (ctx.settings as BaseSettings).compactAt,
      turn: Math.floor(talk.length / 2), news: promptNews, labels: spec.compactLabels, facts: updates, ruling,
    });
    if (compacted) await ctx.state.append("summary", compacted);
    if (pending !== null) await ctx.state.set("pendingSummary", null);
    await record(ctx, user, text, changes);
    const nextTalk = [...talk, user, { role: "assistant" as const, text }];
    const nextStored = compacted ? [...stored, compacted] : stored;
    const speculative = await prepareSpeculativeCompact(ctx, nextTalk, nextStored, compactAt);
    return finishPassage(ctx, { before, news: hookNews, story: text }, speculative, ruling);
  });
  const promptPrefix = spec.promptPrefix ?? "[player]", hookPrefix = spec.hookPrefix ?? "[player]";
  const openCtx = (ctx: StandardNarratorCtx<G>) => ({ state: ctx.state, show: ctx.show, settings: ctx.settings as BaseSettings });
  return definePlugin({ id: spec.id, uses: standardNarratorUses, state: standardNarratorState, settings: spec.settings })
    .provide(narration, narrationMethods(spec.id))
    .provide(main, {
      respond: ({ text }, ctx) => handleOpeningRespond(openCtx(ctx), () => tell(ctx, `${promptPrefix} ${text}`, `${hookPrefix} ${text}`)),
      takeOver: async ({ data }, ctx) =>
        handleOpeningTakeOver(
          openCtx(ctx), data, (await ctx.state.len("talk")) === 0,
          (o) => seed(ctx, o),
          () => tell(ctx, `[event] ${JSON.stringify(data)}`),
        ),
    })
    .provide(opening, {
      pick: ({ id }, ctx) => handleOpeningPick(openCtx(ctx), id, (o) => seed(ctx, o)),
    })
    .provide(activity, {
      locked: async (_, ctx) => ((await ctx.state.get("awaitingOpening")) ? { locked: true, reason: "Choose an opening first" } : { locked: false }),
    })
    .provide(history, talkHistoryMethods())
    .provide(view, {
      async show(_, ctx) {
        const focus = await openingFocusIfAwaiting(openCtx(ctx));
        if (focus) return focus;
        return [
          ...summaryPanelBlocks(await ctx.state.get("summary")),
          ...(spec.extraViews ? await spec.extraViews(ctx) : []),
        ];
      },
    });
}
