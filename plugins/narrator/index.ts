import { z } from "zod";
import { appendOnly, definePlugin, every, fail, main, view, type Ctx } from "#kernel";
import { after } from "#contracts/after";
import { facts } from "#contracts/facts";
import { messageSchema, model, type Message } from "#contracts/model";
import { handleOpeningPick, handleOpeningRespond, handleOpeningTakeOver, opening, openingFocusIfAwaiting, openingsSchema, seedProseOpening } from "#contracts/opening";
import { plot } from "#contracts/plot";
import { review } from "#contracts/review";

const perspectiveSchema = z.enum(["default", "first", "second", "third", "omniscient"]);
const lengthSchema = z.enum(["short", "medium", "long"]);
const dialogueSchema = z.enum(["low", "balanced", "high"]);
const summarySchema = z.object({ upTo: z.int().min(1), text: z.string() });
type Summary = z.infer<typeof summarySchema>;

const STYLE_DEFAULTS = { perspective: "default", length: "medium", dialogue: "balanced" } as const;
const STYLE_FIELDS = ["perspective", "length", "dialogue"] as const;
/** Keep at least the two most recent turn pairs verbatim, and wait until a large chunk has accumulated. */
const KEEP_RECENT_PAIRS = 2;
const MIN_COMPACT_PAIRS = 6;

const uses = { model, facts: every(facts), reviewers: every(review), after: every(after), plots: every(plot) };
const state = {
  // Sent to the model as it is and only ever added to, so the provider can reuse what it has read.
  talk: appendOnly(messageSchema),
  // What it was told, by id, as the conversation says it: only what changed, null for what is gone.
  told: appendOnly(z.record(z.string(), z.string().nullable())),
  // Chunked compaction snapshots: append-only so undo restores earlier summaries cleanly while talk stays complete.
  summary: appendOnly(summarySchema),
  awaitingOpening: z.boolean().default(false),
};
const settings = z.strictObject({
  world: z.string().optional().describe("Background and rules of the world, sent to the narrator at the start"),
  openings: openingsSchema,
  perspective: perspectiveSchema
    .default("default")
    .describe("Narrative point of view; default keeps the world's own style")
    .meta({ player: true }),
  length: lengthSchema.default("medium").describe("Preferred length of each story passage").meta({ player: true }),
  dialogue: dialogueSchema.default("balanced").describe("Share of character dialogue versus narration").meta({ player: true }),
  note: z.string().max(400).default("").describe("Optional author's note guiding tone or focus for upcoming passages").meta({ player: true }),
  compactAt: z
    .int()
    .min(1000)
    .max(500_000)
    .default(24_000)
    .describe("Compact older passages once uncompacted conversation length reaches this many characters"),
});

type C = Ctx<typeof uses, typeof state, typeof settings>;

/** Only tells the story. What it means for the game is somebody else's work, once it is told. */
export default definePlugin({ id: "official.narrator", uses, state, settings })
  .provide(main, {
    respond: ({ text }, ctx) => handleOpeningRespond(ctx, () => tell(ctx, `[player] ${text}`)),
    takeOver: async ({ data }, ctx) =>
      handleOpeningTakeOver(ctx, data, (await ctx.state.get("talk")).length === 0, (o) => seedProseOpening(ctx, buildSystem(ctx), o, (n) => learn(ctx, n, "")), () => tell(ctx, `[event] ${JSON.stringify(data)}`)),
  })
  .provide(opening, { pick: ({ id }, ctx) => handleOpeningPick(ctx, id, (o) => seedProseOpening(ctx, buildSystem(ctx), o, (n) => learn(ctx, n, ""))) })
  .provide(view, {
    async show(_, ctx) {
      const focus = await openingFocusIfAwaiting(ctx);
      if (focus) return focus;
      const latest = (await ctx.state.get("summary")).at(-1);
      if (!latest) return [];
      const turns = Math.floor((latest.upTo - 1) / 2);
      return [
        {
          place: "panel" as const,
          block: {
            type: "card" as const,
            title: { key: "summary_title" },
            text: latest.text,
            rows: [{ name: { key: "summary_covered" }, value: { key: "summary_turns", values: { count: turns } } }],
          },
        },
      ];
    },
  });

function buildSystem(ctx: C): { role: "system"; text: string } {
  const { world } = ctx.settings;
  // A model follows a language's English name more reliably than its tag.
  const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
  const rules = ctx.t("rules", { language });
  return { role: "system", text: world ? `${rules}\n\n${world}` : rules };
}

async function tell(ctx: C, news: string): Promise<null> {
  const talk = await ctx.state.get("talk");
  const add = async (message: Message) => {
    talk.push(message);
    await ctx.state.append("talk", message);
  };
  const before = talk.at(-1)?.text ?? "";
  if (talk.length === 0) await add(buildSystem(ctx));
  const latestSummary = (await ctx.state.get("summary")).at(-1);
  const compacted = await maybeCompact(ctx, talk, latestSummary);
  const activeSummary = compacted ?? latestSummary;
  for (const keeper of ctx.use.plots) await keeper.settle(null);
  const updates = await learn(ctx, news, before, compacted !== undefined);
  await add({ role: "user", text: updates ? `${news}\n\n[facts]\n${updates}` : news });

  const sent: Message[] = activeSummary
    ? [
        talk[0]!,
        { role: "user", text: ctx.t("summary_prefix", { summary: activeSummary.text }) },
        { role: "assistant", text: ctx.t("summary_ack") },
        ...talk.slice(activeSummary.upTo),
      ]
    : talk;

  const { text } = await ctx.use.model.text({ purpose: "narrate", messages: sent, preview: true });
  if (!text.trim()) throw fail("unavailable", "The model answered nothing", { retryable: true });
  await add({ role: "assistant", text });
  await ctx.show({ type: "text", text });
  // A story that was told and paid for is worth more than its bookkeeping.
  // They run side by side, so the player waits only for the slowest.
  await Promise.all(ctx.use.reviewers.map((reviewer) => reviewer.review({ before, news, story: text }).catch(() => {})));
  for (const hook of ctx.use.after) await hook.after({ before, news, story: text }).catch(() => {});
  return null;
}

const stripFacts = (text: string) => {
  const cut = text.indexOf("\n\n[facts]\n");
  return cut < 0 ? text : text.slice(0, cut);
};

/** Compacts ~60% of older uncompacted turn pairs at once so prompt prefixes stay cache-stable between compactions. */
async function maybeCompact(ctx: C, talk: Message[], latest: Summary | undefined): Promise<Summary | undefined> {
  const upTo = latest?.upTo ?? 1;
  const uncompacted = talk.slice(upTo);
  const pairs = Math.floor(uncompacted.length / 2);
  if (pairs < MIN_COMPACT_PAIRS) return undefined;
  const chars = uncompacted.reduce((total, message) => total + message.text.length, 0);
  if (chars < ctx.settings.compactAt) return undefined;
  const maxTake = Math.max(1, Math.min(pairs - KEEP_RECENT_PAIRS, Math.ceil(pairs * 0.6)));
  const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
  const formatExcerpt = (count: number) =>
    talk
      .slice(upTo, upTo + count * 2)
      .map((m) => `${m.role === "user" ? "Player" : "Story"}: ${m.role === "user" ? stripFacts(m.text) : m.text}`)
      .join("\n\n");
  try {
    // Strip narrator-only [facts] blocks; fast-fail if one pair cannot fit, otherwise binary-search largest fitting prefix.
    const buildPrompt = (count: number): string | undefined => {
      const excerpt = formatExcerpt(count);
      try {
        return latest ? ctx.t("compact_update", { previous: latest.text, excerpt }) : ctx.t("compact_first", { excerpt });
      } catch {
        return undefined;
      }
    };
    const sliceChars = talk.slice(upTo, upTo + maxTake * 2).reduce((n, m) => n + m.text.length, 0);
    let takePairs = maxTake;
    let prompt = sliceChars <= 400_000 ? buildPrompt(takePairs) : undefined;
    if (!prompt) {
      const one = buildPrompt(1);
      if (!one) return undefined;
      let lo = 1;
      let hi = maxTake;
      prompt = one;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const candidate = buildPrompt(mid);
        if (candidate) ((lo = mid), (prompt = candidate));
        else hi = mid - 1;
      }
      takePairs = lo;
    }
    const nextUpTo = upTo + takePairs * 2;
    const { text } = await ctx.use.model.text({
      purpose: "compact",
      preview: false,
      messages: [
        { role: "system", text: ctx.t("compact_rules", { language }) },
        { role: "user", text: prompt },
      ],
    });
    const clean = text.trim();
    if (!clean) return undefined;
    const next: Summary = { upTo: nextUpTo, text: clean };
    await ctx.state.append("summary", next);
    return next;
  } catch {
    // A failed compaction never blocks or loses the story turn.
    return undefined;
  }
}

/** What is new, different or gone since the narrator was last told, whoever keeps it. */
async function learn(ctx: C, news: string, before: string, reset = false): Promise<string> {
  const prev = new Map((await ctx.state.get("told")).flatMap(Object.entries<string | null>));
  const told = reset ? new Map<string, string | null>() : new Map(prev);
  const changes: Record<string, string | null> = {};
  const updates: string[] = [];
  const apply = (entries: [string, string][]) => {
    const fresh = entries.filter(([id, text]) => told.get(id) !== text);
    for (const [id] of entries) {
      told.delete(id);
      prev.delete(id);
    }
    Object.assign(changes, Object.fromEntries(fresh));
    if (fresh.length > 0) updates.push(fresh.map(([, text]) => text).join("\n"));
  };
  const style: [string, string][] = [];
  for (const field of STYLE_FIELDS) {
    const id = `official.narrator/${field}`;
    const value = ctx.settings[field];
    const def = STYLE_DEFAULTS[field];
    const prior = prev.get(id);
    const hadNonDefault = prior !== undefined && prior !== null && prior !== ctx.t(`style_${field}_${def}`);
    if (value !== def || (reset ? hadNonDefault : prev.has(id))) style.push([id, ctx.t(`style_${field}_${value}`)]);
  }
  const noteId = "official.narrator/note", noteText = ctx.settings.note.trim(), prevNote = prev.get(noteId);
  const hadNote = Boolean(prevNote && prevNote !== ctx.t("style_note_clear"));
  if (noteText) style.push([noteId, ctx.t("style_note", { note: noteText })]);
  else if (reset ? hadNote : prev.has(noteId)) style.push([noteId, ctx.t("style_note_clear")]);
  apply(style);
  for (const keeper of ctx.use.facts) apply(Object.entries(await keeper.tell({ news, before })));
  const gone: [string, string][] = [];
  for (const [id, text] of reset ? prev : told) {
    if (text === null) continue;
    changes[id] = null;
    if (!id.startsWith("official.narrator/")) gone.push([id, text]);
  }
  const short = (text: string) => (text.length > 80 ? `${text.slice(0, 80)}...` : text);
  if (gone.length > 0) updates.push(ctx.t("gone", { list: gone.map(([, text]) => short(text)).join(" / ") }));
  if (Object.keys(changes).length > 0) await ctx.state.append("told", changes);
  return updates.join("\n\n");
}
