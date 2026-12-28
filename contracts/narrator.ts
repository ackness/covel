import { z } from "zod";
import { appendOnly, definePlugin, every, fail, main, view, type BlockInput, type Ctx, type Place } from "#kernel";
import { activity } from "./activity.ts";
import { after } from "./after.ts";
import { buildCompactedMessages, compactAtSchema, maybeCompactTalk, summaryPanelBlocks, summarySchema } from "./compaction.ts";
import { diffFacts, facts } from "./facts.ts";
import { history, talkHistoryMethods } from "./history.ts";
import { messageSchema, model, type Message } from "./model.ts";
import { handleOpeningPick, handleOpeningRespond, handleOpeningTakeOver, opening, openingFocusIfAwaiting, openingsSchema, seedProseOpening, type Opening } from "./opening.ts";
import { plot } from "./plot.ts";
import { review, runTurnHooks } from "./review.ts";

export const standardStyleFields = {
  openings: openingsSchema,
  perspective: z.enum(["default", "first", "second", "third", "omniscient"]).default("default").describe("Narrative point of view; default keeps the world's own style").meta({ player: true }),
  length: z.enum(["short", "medium", "long"]).default("medium").describe("Preferred length of each story passage").meta({ player: true }),
  note: z.string().max(400).default("").describe("Optional author's note guiding tone or focus for upcoming passages").meta({ player: true }),
  compactAt: compactAtSchema,
};

export const standardNarratorUses = {
  model,
  facts: every(facts),
  reviewers: every(review),
  after: every(after),
  plots: every(plot),
};

export const standardNarratorState = {
  // Append-only history preserves provider prompt prefixes; summaries stay append-only so undo restores cleanly.
  talk: appendOnly(messageSchema),
  told: appendOnly(z.record(z.string(), z.string().nullable())),
  summary: appendOnly(summarySchema),
  awaitingOpening: z.boolean().default(false),
};

type BaseSettings = { world?: string; openings: readonly Opening[]; compactAt: number };
type StandardSettingsSpec = z.ZodObject<{ openings: typeof openingsSchema; compactAt: typeof compactAtSchema } & z.ZodRawShape, any>;
export type StandardNarratorCtx<G extends StandardSettingsSpec> = Ctx<typeof standardNarratorUses, typeof standardNarratorState, G>;

/** Shared execution loop for single-stream narrators (talk, diffed facts, episode compaction, openings, history, hooks). */
export function defineStandardNarrator<G extends StandardSettingsSpec>(spec: {
  id: string;
  settings: G;
  promptPrefix?: string;
  compactLabels?: { user?: string; assistant?: string };
  styleDefaults?: Record<string, string>;
  buildSystem?: (ctx: StandardNarratorCtx<G>, language: string) => { role: "system"; text: string };
  extraViews?: (ctx: StandardNarratorCtx<G>) => Promise<{ place: Place; block: BlockInput }[]> | { place: Place; block: BlockInput }[];
}) {
  const defaultSystem = (ctx: StandardNarratorCtx<G>, language: string): { role: "system"; text: string } => {
    const { world } = ctx.settings as BaseSettings;
    const rules = ctx.t("rules", { language });
    return { role: "system", text: world ? `${rules}\n\n${world}` : rules };
  };
  const systemOf = (ctx: StandardNarratorCtx<G>) => {
    // A model follows a language's English name more reliably than its tag.
    const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
    return spec.buildSystem ? spec.buildSystem(ctx, language) : defaultSystem(ctx, language);
  };
  const stylePrefix = `${spec.id}/`;

  async function learn(ctx: StandardNarratorCtx<G>, news: string, before: string, reset = false): Promise<string> {
    const prevTold = await ctx.state.get("told");
    const groups: [string, string][][] = [];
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
      groups.push(style);
    }
    for (const keeper of ctx.use.facts) groups.push(Object.entries(await keeper.tell({ news, before })));
    const { groups: added, gone, changes } = diffFacts(prevTold, groups, reset);
    const updates = added.map((g) => g.join("\n"));
    const lost = spec.styleDefaults ? gone.filter(([id]) => !id.startsWith(stylePrefix)) : gone;
    if (lost.length > 0) updates.push(ctx.t("gone", { list: lost.map(([, t]) => (t.length > 80 ? `${t.slice(0, 80)}...` : t)).join(" / ") }));
    if (Object.keys(changes).length > 0) await ctx.state.append("told", changes);
    return updates.join("\n\n");
  }

  async function tell(ctx: StandardNarratorCtx<G>, promptNews: string, hookNews = promptNews): Promise<null> {
    const talk = await ctx.state.get("talk");
    const add = async (message: Message) => {
      talk.push(message);
      await ctx.state.append("talk", message);
    };
    const before = talk.at(-1)?.text ?? "";
    if (talk.length === 0) await add(systemOf(ctx));
    const summaries = await ctx.state.get("summary");
    const compacted = await maybeCompactTalk({
      talk, stored: summaries, compactAt: (ctx.settings as BaseSettings).compactAt, signal: ctx.signal, language: ctx.language,
      t: (k, v) => ctx.t(k, v),
      compact: async (messages) => (await ctx.use.model.text({ purpose: "compact", preview: false, messages })).text,
      ...(spec.compactLabels ? { labels: spec.compactLabels } : {}),
    });
    if (compacted) (summaries.push(compacted), await ctx.state.append("summary", compacted));
    for (const keeper of ctx.use.plots) await keeper.settle(null);
    const updates = await learn(ctx, hookNews, before, compacted !== undefined);
    await add({ role: "user", text: updates ? `${promptNews}\n\n[facts]\n${updates}` : promptNews });

    const sent = buildCompactedMessages(talk, summaries, {
      prefix: (ep) => ctx.t("summary_prefix", { summary: ep.text }),
      ack: ctx.t("summary_ack"),
    });
    const { text } = await ctx.use.model.text({ purpose: "narrate", messages: sent, preview: true });
    if (!text.trim()) throw fail("unavailable", "The model answered nothing", { retryable: true });
    await add({ role: "assistant", text });
    await ctx.show({ type: "text", text });
    await runTurnHooks(ctx.use.reviewers, ctx.use.after, { before, news: hookNews, story: text }, () => ctx.show({ type: "text", text: { key: "hook_failed" } }));
    return null;
  }

  const promptPrefix = spec.promptPrefix ?? "[player]";
  const openCtx = (ctx: StandardNarratorCtx<G>) => ({ state: ctx.state, show: ctx.show, settings: ctx.settings as BaseSettings });
  return definePlugin({ id: spec.id, uses: standardNarratorUses, state: standardNarratorState, settings: spec.settings })
    .provide(main, {
      respond: ({ text }, ctx) => handleOpeningRespond(openCtx(ctx), () => tell(ctx, `${promptPrefix} ${text}`, `[player] ${text}`)),
      takeOver: async ({ data }, ctx) =>
        handleOpeningTakeOver(
          openCtx(ctx), data, (await ctx.state.len("talk")) === 0,
          (o) => seedProseOpening(ctx, systemOf(ctx), o, (n) => learn(ctx, n, "")),
          () => tell(ctx, `[event] ${JSON.stringify(data)}`),
        ),
    })
    .provide(opening, {
      pick: ({ id }, ctx) => handleOpeningPick(openCtx(ctx), id, (o) => seedProseOpening(ctx, systemOf(ctx), o, (n) => learn(ctx, n, ""))),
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
