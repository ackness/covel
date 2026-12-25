import { z } from "zod";
import { appendOnly, definePlugin, every, fail, main, type Ctx } from "#kernel";
import { after } from "#contracts/after";
import { facts } from "#contracts/facts";
import { messageSchema, model, type Message } from "#contracts/model";
import { plot } from "#contracts/plot";
import { review } from "#contracts/review";
import { scene } from "#contracts/scene";

const actorSchema = z.strictObject({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  aliases: z.array(z.string().trim().min(1)).default([]),
  voice: z.string().trim().min(1).describe("Character personality, voice, and motivation"),
});
type Actor = z.infer<typeof actorSchema>;

const uses = { model, facts: every(facts), reviewers: every(review), after: every(after), scenes: every(scene), plots: every(plot) };
const state = {
  // Per-character append-only histories preserve provider prompt prefixes; `kind` isolates internal markers from character ids.
  talk: appendOnly(z.object({ kind: z.enum(["actor", "narrator"]).optional(), speaker: z.string(), message: messageSchema })),
  log: appendOnly(z.object({ kind: z.enum(["news", "actor", "narrator"]).optional(), speaker: z.string(), text: z.string() })),
  told: appendOnly(z.object({ kind: z.enum(["actor", "narrator"]).optional(), speaker: z.string(), changes: z.record(z.string(), z.string().nullable()) })),
  heard: z.record(z.string(), z.int().min(0)).default({}),
  lastSpeaker: z.string().nullable().default(null),
  cursor: z.int().min(0).default(0),
};
const settings = z
  .strictObject({
    world: z.string().optional().describe("Background and rules of the world"),
    cast: z.array(actorSchema).default([]).meta({ description: "Characters voiced individually", grows: true }),
    maxSpeakers: z.int().min(1).max(4).default(2).describe("Maximum characters who speak in a single turn").meta({ player: true }),
    strategy: z.enum(["mention", "round-robin"]).default("mention").describe("How to pick who speaks next").meta({ player: true }),
  })
  .refine(({ cast }) => new Set(cast.map((c) => c.id)).size === cast.length, "cast entries must have distinct ids");

type C = Ctx<typeof uses, typeof state, typeof settings>;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isNews = (e: { kind?: string; speaker: string }) => (e.kind ? e.kind === "news" : e.speaker === "_news");
const isNarrator = (e: { kind?: string; speaker: string }) => (e.kind ? e.kind === "narrator" : e.speaker === "_narrator");
const isActor = (e: { kind?: string; speaker: string }, id: string) => (e.kind ? e.kind === "actor" && e.speaker === id : e.speaker === id);

/** Voices each speaking character in its own model@1 call and outputs plain `Name: "..."` lines. */
export default definePlugin({ id: "official.narrator-cast", uses, state, settings }).provide(main, {
  respond: ({ text }, ctx) => tell(ctx, `[player] ${text}`),
  takeOver: ({ data }, ctx) => tell(ctx, `[event] ${JSON.stringify(data)}`),
});

async function eligibleCast(ctx: C): Promise<Actor[]> {
  const scenePlugin = ctx.use.scenes[0];
  if (!scenePlugin) return ctx.settings.cast;
  const { present } = await scenePlugin.current(null);
  if (present.length === 0) return [];
  const seen = new Set<string>();
  const out: Actor[] = [];
  for (const p of present) {
    // Prefer exact id matches over name/alias collisions, and deduplicate by resolved actor id.
    const found =
      ctx.settings.cast.find((c) => c.id === p.id) ??
      ctx.settings.cast.find((c) => same(c.name, p.name) || c.aliases.some((a) => same(a, p.name)));
    const actor: Actor = found
      ? { ...found, aliases: [...new Set([...found.aliases, ...p.aliases])] }
      : { id: p.id, name: p.name, aliases: p.aliases, voice: p.expression ?? "" };
    if (seen.has(actor.id)) continue;
    seen.add(actor.id);
    out.push(actor);
  }
  return out;
}

function pickSpeakers(eligible: Actor[], news: string, maxSpeakers: number, strategy: "mention" | "round-robin", lastSpeaker: string | null, cursor: number) {
  const limit = Math.min(maxSpeakers, eligible.length);
  const picked: Actor[] = [];
  const chosen = new Set<string>();
  if (strategy === "mention") {
    const lower = news.toLowerCase();
    const hits = eligible
      .map((actor) => ({
        actor,
        pos: Math.min(...[actor.name, ...actor.aliases].filter((n) => n.length >= 2).map((n) => lower.indexOf(n.toLowerCase())).filter((p) => p >= 0), Infinity),
      }))
      .filter((h) => h.pos < Infinity)
      .sort((a, b) => a.pos - b.pos);
    for (const { actor } of hits) if (picked.length < limit) (picked.push(actor), chosen.add(actor.id));
  }
  const start = eligible.length > 0 ? cursor % eligible.length : 0;
  const order = Array.from({ length: eligible.length }, (_, i) => (start + i) % eligible.length);
  if (eligible.length > 1 && lastSpeaker) order.sort((a, b) => Number(eligible[a]!.id === lastSpeaker) - Number(eligible[b]!.id === lastSpeaker));
  for (const idx of order) {
    if (picked.length >= limit) break;
    const actor = eligible[idx]!;
    if (!chosen.has(actor.id)) (picked.push(actor), chosen.add(actor.id));
  }
  const tailIdx = picked.length > 0 ? eligible.findIndex((a) => a.id === picked.at(-1)!.id) : -1;
  return { picked, nextCursor: tailIdx >= 0 ? (tailIdx + 1) % eligible.length : 0 };
}

function formatLine(name: string, raw: string): string {
  const text = raw.trim();
  const low = text.toLowerCase();
  const n = name.toLowerCase();
  return low.startsWith(`${n}:`) || low.startsWith(`${n}\uff1a`) ? text : `${name}: ${text}`;
}

async function tell(ctx: C, news: string): Promise<null> {
  const allTalk = await ctx.state.get("talk");
  const allTold = await ctx.state.get("told");
  const log = await ctx.state.get("log");
  const heard = { ...(await ctx.state.get("heard")) };
  const lastNews = log.findLastIndex(isNews);
  const before = (lastNews >= 0 ? log.slice(lastNews + 1) : log)
    .filter((entry) => !isNews(entry))
    .map((entry) => entry.text)
    .join("\n\n");
  for (const keeper of ctx.use.plots) await keeper.settle(null);
  // Query each facts@1 keeper once per turn to preserve single-shot side effects, then diff per speaker.
  const factGroups: [string, string][][] = [];
  for (const keeper of ctx.use.facts) factGroups.push(Object.entries(await keeper.tell({ news, before })));
  const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
  const appendTalk = (kind: "actor" | "narrator", speaker: string, message: Message) =>
    (allTalk.push({ kind, speaker, message }), ctx.state.append("talk", { kind, speaker, message }));
  const appendLog = (kind: "news" | "actor" | "narrator", speaker: string, text: string) =>
    (log.push({ kind, speaker, text }), ctx.state.append("log", { kind, speaker, text }));
  const recordTold = async (kind: "actor" | "narrator", speaker: string, changes: Record<string, string | null>) => {
    if (Object.keys(changes).length === 0) return;
    allTold.push({ kind, speaker, changes });
    await ctx.state.append("told", { kind, speaker, changes });
  };

  await appendLog("news", "", news);
  const eligible = await eligibleCast(ctx);
  if (eligible.length === 0) {
    const msgs = allTalk.filter(isNarrator).map((t) => t.message);
    const freshSys: Message | undefined =
      msgs.length === 0 ? { role: "system", text: [ctx.t("fallback_rules", { language }), ctx.settings.world].filter(Boolean).join("\n\n") } : undefined;
    if (freshSys) msgs.push(freshSys);
    const { text: updates, changes } = diffFacts(ctx, allTold, isNarrator, factGroups);
    const user: Message = { role: "user", text: updates ? `${news}\n\n[facts]\n${updates}` : news };
    msgs.push(user);
    const { text } = await ctx.use.model.text({ purpose: "narrate", messages: msgs, preview: true });
    if (!text.trim()) throw fail("unavailable", "The model answered nothing", { retryable: true });
    if (freshSys) await appendTalk("narrator", "", freshSys);
    await appendTalk("narrator", "", user);
    await appendTalk("narrator", "", { role: "assistant", text });
    await recordTold("narrator", "", changes);
    await appendLog("narrator", "", text);
    await ctx.show({ type: "text", text });
    return finishTurn(ctx, before, news, text);
  }

  const { picked, nextCursor } = pickSpeakers(
    eligible, news, ctx.settings.maxSpeakers, ctx.settings.strategy,
    await ctx.state.get("lastSpeaker"), await ctx.state.get("cursor"),
  );
  const lines: string[] = [];
  let lastSpoke: string | null = null;
  for (const actor of picked) {
    if (ctx.signal.aborted) throw fail("cancelled", "The player stopped it", { retryable: true });
    const matchActor = (e: { kind?: string; speaker: string }) => isActor(e, actor.id);
    const msgs = allTalk.filter(matchActor).map((t) => t.message);
    const rules = ctx.t("rules", { language, name: actor.name, voice: actor.voice || actor.name });
    const freshSys: Message | undefined = msgs.length === 0 ? { role: "system", text: [rules, ctx.settings.world].filter(Boolean).join("\n\n") } : undefined;
    if (freshSys) msgs.push(freshSys);
    const { text: updates, changes } = diffFacts(ctx, allTold, matchActor, factGroups);
    const missed = log.slice(heard[actor.id] ?? 0).filter((e) => !matchActor(e)).map((e) => e.text).join("\n\n");
    const user: Message = { role: "user", text: updates ? `${missed || news}\n\n[facts]\n${updates}` : (missed || news) };
    msgs.push(user);
    try {
      const { text } = await ctx.use.model.text({ purpose: "actor", messages: msgs, preview: false });
      const clean = text.trim();
      if (!clean) continue;
      const formatted = formatLine(actor.name, clean);
      if (freshSys) await appendTalk("actor", actor.id, freshSys);
      await appendTalk("actor", actor.id, user);
      await appendTalk("actor", actor.id, { role: "assistant", text: formatted });
      await recordTold("actor", actor.id, changes);
      await appendLog("actor", actor.id, formatted);
      heard[actor.id] = log.length;
      lines.push(formatted);
      lastSpoke = actor.id;
    } catch (error) {
      if (ctx.signal.aborted) throw error;
    }
  }
  if (ctx.signal.aborted) throw fail("cancelled", "The player stopped it", { retryable: true });
  if (lines.length === 0) throw fail("unavailable", "No character answered", { retryable: true });

  const combined = lines.join("\n\n");
  await ctx.state.set("heard", heard);
  await ctx.state.set("lastSpeaker", lastSpoke);
  await ctx.state.set("cursor", nextCursor);
  await ctx.show({ type: "text", text: combined });
  return finishTurn(ctx, before, news, combined);
}

async function finishTurn(ctx: C, before: string, news: string, story: string): Promise<null> {
  await Promise.all(ctx.use.reviewers.map((reviewer) => reviewer.review({ before, news, story }).catch(() => {})));
  for (const hook of ctx.use.after) await hook.after({ before, news, story }).catch(() => {});
  return null;
}

function diffFacts(
  ctx: C,
  allTold: { kind?: "actor" | "narrator"; speaker: string; changes: Record<string, string | null> }[],
  match: (t: { kind?: "actor" | "narrator"; speaker: string }) => boolean,
  factGroups: [string, string][][],
): { text: string; changes: Record<string, string | null> } {
  const told = new Map(allTold.filter(match).flatMap((t) => Object.entries<string | null>(t.changes)));
  const changes: Record<string, string | null> = {};
  const updates: string[] = [];
  for (const entries of factGroups) {
    const fresh = entries.filter(([id, text]) => told.get(id) !== text);
    for (const [id] of entries) told.delete(id);
    Object.assign(changes, Object.fromEntries(fresh));
    if (fresh.length > 0) updates.push(fresh.map(([, text]) => text).join("\n"));
  }
  const gone = [...told].filter(([, text]) => text !== null) as [string, string][];
  for (const [id] of gone) changes[id] = null;
  if (gone.length > 0) updates.push(ctx.t("gone", { list: gone.map(([, t]) => (t.length > 80 ? `${t.slice(0, 80)}...` : t)).join(" / ") }));
  return { text: updates.join("\n\n"), changes };
}
