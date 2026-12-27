import { z } from "zod";
import { appendOnly, definePlugin, every, fail, main, view, type Ctx } from "#kernel";
import { after } from "#contracts/after";
import { activity } from "#contracts/activity";
import { buildCompactedMessages, compactAtSchema, compactBacklog, episodeSummarySchema, maybeCompactTalk } from "#contracts/compaction";
import { decision } from "#contracts/decision";
import { diffFacts, facts } from "#contracts/facts";
import { history, projectPlayerPrompt, searchHistoryTurns, type HistoryTurn } from "#contracts/history";
import { lore, type LoreProfile } from "#contracts/lore";
import { messageSchema, model, type Message } from "#contracts/model";
import { handleOpeningPick, handleOpeningRespond, handleOpeningTakeOver, opening, openingFocusIfAwaiting, openingsSchema, type Opening } from "#contracts/opening";
import { plot } from "#contracts/plot";
import { review, runTurnHooks } from "#contracts/review";
import { scene } from "#contracts/scene";

const actorSchema = z.strictObject({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  aliases: z.array(z.string().trim().min(1)).default([]),
  voice: z.string().trim().min(1).describe("Character personality, voice, and motivation"),
  rules: z.array(z.string().trim().min(1)).default([]).describe("Roleplay rules for this character"),
  secrets: z.array(z.string().trim().min(1)).default([]).describe("Private knowledge or hidden agenda known only to this character"),
});
type ResolvedActor = {
  id: string;
  name: string;
  aliases: string[];
  voice: string;
  background?: string;
  rules: string[];
  secrets: string[];
};

const uses = {
  model,
  facts: every(facts),
  reviewers: every(review),
  after: every(after),
  scenes: every(scene),
  plots: every(plot),
  lores: every(lore),
  decisions: every(decision),
};
const state = {
  // Per-character append-only histories preserve provider prompt prefixes; `kind` isolates internal markers from character ids.
  talk: appendOnly(z.object({ kind: z.enum(["actor", "narrator"]).optional(), speaker: z.string(), message: messageSchema })),
  log: appendOnly(
    z.object({
      kind: z.enum(["news", "actor", "narrator"]).optional(),
      speaker: z.string(),
      text: z.string(),
      present: z.array(z.string()).optional(),
    }),
  ),
  told: appendOnly(z.object({ kind: z.enum(["actor", "narrator"]).optional(), speaker: z.string(), changes: z.record(z.string(), z.string().nullable()) })),
  summary: appendOnly(episodeSummarySchema.extend({ kind: z.enum(["actor", "narrator"]), speaker: z.string() })),
  heard: z.record(z.string(), z.int().min(0)).default({}),
  lastSpeaker: z.string().nullable().default(null),
  cursor: z.int().min(0).default(0),
  awaitingOpening: z.boolean().default(false),
};
const settings = z
  .strictObject({
    world: z.string().optional().describe("Background and rules of the world"),
    openings: openingsSchema,
    cast: z.array(actorSchema).default([]).meta({ description: "Characters voiced individually", grows: true }),
    maxSpeakers: z.int().min(1).max(4).default(2).describe("Maximum characters who speak in a single turn").meta({ player: true }),
    strategy: z.enum(["mention", "round-robin", "smart"]).default("mention").describe("How to pick who speaks next").meta({ player: true }),
    compactAt: compactAtSchema,
  })
  .refine(({ cast }) => new Set(cast.map((c) => c.id)).size === cast.length, "cast entries must have distinct ids");

type C = Ctx<typeof uses, typeof state, typeof settings>;
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const uniq = (xs: readonly string[]) => xs.filter((x, i) => x.trim() && xs.findIndex((y) => same(x, y)) === i);
const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 3)}...`);
const isNews = (e: { kind?: string; speaker: string }) => (e.kind ? e.kind === "news" : e.speaker === "_news");
const isNarrator = (e: { kind?: string; speaker: string }) => (e.kind ? e.kind === "narrator" : e.speaker === "_narrator");
const isActor = (e: { kind?: string; speaker: string }, id: string) => (e.kind ? e.kind === "actor" && e.speaker === id : e.speaker === id);

/** Projects cast's shared player-visible `log` into chronological turns (never touching private actor secrets). */
function projectCastLogTurns(log: readonly { kind?: string; speaker: string; text: string }[]): HistoryTurn[] {
  const turns: HistoryTurn[] = [];
  let curPlayer: string | undefined, curLines: string[] = [], hasTurn = false;
  const flush = () => {
    if (!hasTurn || curLines.length === 0) return;
    turns.push({ turn: turns.length, ...(curPlayer ? { player: curPlayer } : {}), story: curLines.join("\n\n") });
    curPlayer = undefined; curLines = []; hasTurn = false;
  };
  for (const entry of log) {
    if (isNews(entry)) { flush(); curPlayer = projectPlayerPrompt(entry.text); hasTurn = true; }
    else { if (!hasTurn) hasTurn = true; curLines.push(entry.text); }
  }
  flush();
  return turns;
}

/** Voices each speaking character in its own model@1 call and outputs plain `Name: "..."` lines. */
export default definePlugin({ id: "official.narrator-cast", uses, state, settings })
  .provide(main, {
    respond: ({ text }, ctx) => handleOpeningRespond(ctx, () => tell(ctx, `[player] ${text}`)),
    takeOver: async ({ data }, ctx) =>
      handleOpeningTakeOver(
        ctx,
        data,
        (await ctx.state.len("talk")) === 0 && (await ctx.state.len("log")) === 0,
        (o) => seedOpening(ctx, o),
        () => tell(ctx, `[event] ${JSON.stringify(data)}`),
      ),
  })
  .provide(opening, { pick: ({ id }, ctx) => handleOpeningPick(ctx, id, (o) => seedOpening(ctx, o)) })
  .provide(activity, {
    locked: async (_, ctx) => ((await ctx.state.get("awaitingOpening")) ? { locked: true, reason: "Choose an opening first" } : { locked: false }),
  })
  .provide(history, {
    async search(input, ctx) {
      // Per-actor and fallback summaries use local streams rather than global log indices; expose full global log search cleanly.
      return searchHistoryTurns(projectCastLogTurns(await ctx.state.get("log")), [], input);
    },
    async expand({ from, until }, ctx) {
      const turns = projectCastLogTurns(await ctx.state.get("log"));
      const start = Math.min(from, turns.length), end = Math.min(until, turns.length);
      return { totalTurns: turns.length, from: start, until: end, turns: turns.slice(start, end) };
    },
  })
  .provide(view, { show: async (_, ctx) => (await openingFocusIfAwaiting(ctx)) ?? [] });

async function seedOpening(ctx: C, chosen: Opening): Promise<null> {
  for (const keeper of ctx.use.plots) await keeper.settle(null);
  const news = '[event] {"reason":"start"}';
  const { eligible, scoped } = await eligibleCast(ctx);
  const presentIds = scoped ? eligible.map((a) => a.id) : undefined;
  const entry = (kind: "news" | "narrator", text: string) =>
    presentIds ? { kind, speaker: "", text, present: presentIds } : { kind, speaker: "", text };
  await ctx.state.append("log", entry("news", news));
  await ctx.state.append("log", entry("narrator", chosen.text));
  if (eligible.length === 0) {
    const factGroups: [string, string][][] = [];
    for (const keeper of ctx.use.facts) factGroups.push(Object.entries(await keeper.tell({ news, before: "" })));
    const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
    const sys: Message = { role: "system", text: [ctx.t("fallback_rules", { language }), ctx.settings.world].filter(Boolean).join("\n\n") };
    const { text: updates, changes } = speakerFacts(ctx, [], isNarrator, factGroups);
    const user: Message = { role: "user", text: updates ? `${news}\n\n[facts]\n${updates}` : news };
    await ctx.state.append("talk", { kind: "narrator", speaker: "", message: sys });
    await ctx.state.append("talk", { kind: "narrator", speaker: "", message: user });
    await ctx.state.append("talk", { kind: "narrator", speaker: "", message: { role: "assistant", text: chosen.text } });
    if (Object.keys(changes).length > 0) await ctx.state.append("told", { kind: "narrator", speaker: "", changes });
  }
  await ctx.show({ type: "text", text: chosen.text });
  return null;
}

function matchLore(
  profiles: LoreProfile[],
  ids: readonly string[],
  names: readonly string[],
  reservedProfileIds: ReadonlySet<string>,
  usedProfileIds: Set<string>,
): LoreProfile | undefined {
  const norm = (s: string) => s.trim().toLowerCase();
  const byId = profiles.find((l) => !usedProfileIds.has(norm(l.id)) && ids.some((id) => same(l.id, id)));
  if (byId) {
    usedProfileIds.add(norm(byId.id));
    return byId;
  }
  const byName = profiles.filter(
    (l) => !usedProfileIds.has(norm(l.id)) && !reservedProfileIds.has(norm(l.id)) && names.some((n) => same(l.name, n)),
  );
  if (byName.length === 1) {
    usedProfileIds.add(norm(byName[0]!.id));
    return byName[0];
  }
  return undefined;
}

async function eligibleCast(ctx: C, spokenIds: ReadonlySet<string> = new Set()): Promise<{ eligible: ResolvedActor[]; scoped: boolean }> {
  const profiles: LoreProfile[] = [];
  for (const lorePlugin of ctx.use.lores) profiles.push(...(await lorePlugin.profiles({})));
  const norm = (s: string) => s.trim().toLowerCase();
  const usedProfileIds = new Set<string>();

  const scenePlugin = ctx.use.scenes[0];
  if (!scenePlugin) {
    const reserved = new Set(ctx.settings.cast.map((c) => norm(c.id)));
    return {
      scoped: false,
      eligible: ctx.settings.cast.map((c) => {
        const profile = matchLore(profiles, [c.id], [c.name], reserved, usedProfileIds);
        const voice = c.voice || profile?.voice || profile?.text || "";
        const background = profile?.text && profile.text !== voice ? profile.text : undefined;
        return {
          id: c.id,
          name: c.name,
          aliases: uniq([...c.aliases, ...(profile?.keys ?? [])]),
          voice,
          ...(background ? { background } : {}),
          rules: uniq([...c.rules, ...(profile?.rules ?? [])]),
          secrets: uniq([...c.secrets, ...(profile?.secrets ?? [])]),
        };
      }),
    };
  }

  const { present } = await scenePlugin.current(null);
  if (present.length === 0) return { scoped: true, eligible: [] };
  const presentIds = new Set(present.map((p) => norm(p.id)));
  const reserved = new Set([...ctx.settings.cast.map((c) => norm(c.id)), ...presentIds]);
  const seen = new Set<string>();
  const out: ResolvedActor[] = [];
  for (const p of present) {
    // Bind by exact scene id first; never match another actor's aliases or merge distinct scene histories.
    const byId = ctx.settings.cast.find((c) => c.id === p.id);
    const byName = byId ? undefined : ctx.settings.cast.find((c) => same(c.name, p.name));
    if (byName && presentIds.has(norm(byName.id))) continue;
    const found = byId ?? (byName && !spokenIds.has(norm(byName.id)) ? byName : undefined);
    const resolvedId = p.id;
    if (seen.has(resolvedId)) continue;
    seen.add(resolvedId);
    const resolvedName = found?.name ?? p.name;
    const baseAliases = uniq([...(found?.aliases ?? []), ...p.aliases]);
    const loreIds = found ? uniq([resolvedId, found.id]) : [resolvedId];
    const profile = matchLore(profiles, loreIds, uniq([resolvedName, p.name]), reserved, usedProfileIds);
    const voice = found?.voice || profile?.voice || profile?.text || p.expression || "";
    const background = profile?.text && profile.text !== voice ? profile.text : undefined;
    out.push({
      id: resolvedId,
      name: resolvedName,
      aliases: uniq([...baseAliases, ...(profile?.keys ?? [])]),
      voice,
      ...(background ? { background } : {}),
      rules: uniq([...(found?.rules ?? []), ...(profile?.rules ?? [])]),
      secrets: uniq([...(found?.secrets ?? []), ...(profile?.secrets ?? [])]),
    });
  }
  return { scoped: true, eligible: out };
}

function pickSpeakers(eligible: ResolvedActor[], news: string, maxSpeakers: number, strategy: "mention" | "round-robin", lastSpeaker: string | null, cursor: number) {
  const limit = Math.min(maxSpeakers, eligible.length);
  const picked: ResolvedActor[] = [];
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

async function pickSmartSpeakers(
  ctx: C,
  eligible: ResolvedActor[],
  news: string,
  before: string,
  maxSpeakers: number,
  lastSpeaker: string | null,
  cursor: number,
) {
  const decider = ctx.use.decisions[0];
  if (eligible.length > 1 && decider) {
    try {
      const questions = Object.fromEntries(
        eligible.map((a, i) => [
          `a${i}`,
          {
            type: "boolean" as const,
            instructions: `Should ${a.name} speak right now in response to the latest turn?`,
            criteria: {
              true: `${a.name} was addressed, directly affected, or has an immediate reaction to voice.`,
              false: `${a.name} can stay quiet this turn.`,
            },
          },
        ]),
      );
      const { answers } = await decider.decide({
        purpose: "decision",
        state: {
          latest: news,
          recent: before,
          lastSpeaker,
          present: eligible.map((a) => ({ name: a.name, voice: a.voice.slice(0, 120) })),
        },
        questions,
      });
      const hasBoolean = eligible.some((_, idx) => answers[`a${idx}`]?.type === "boolean");
      if (hasBoolean) {
        const ranked = eligible
          .map((actor, idx) => {
            const ans = answers[`a${idx}`];
            return { actor, idx, probability: ans?.type === "boolean" ? ans.probability : 0 };
          })
          .sort((a, b) => b.probability - a.probability || a.idx - b.idx);
        const limit = Math.min(maxSpeakers, eligible.length);
        const above = ranked.filter((r) => r.probability >= 0.5).slice(0, limit);
        const picked = (above.length > 0 ? above : ranked.slice(0, 1)).map((r) => r.actor);
        const tailIdx = picked.length > 0 ? eligible.findIndex((a) => a.id === picked.at(-1)!.id) : -1;
        return { picked, nextCursor: tailIdx >= 0 ? (tailIdx + 1) % eligible.length : 0 };
      }
    } catch (error) {
      if (ctx.signal.aborted) throw error;
    }
  }
  return pickSpeakers(eligible, news, maxSpeakers, "mention", lastSpeaker, cursor);
}

function buildActorSystem(ctx: C, language: string, actor: ResolvedActor): string {
  const parts = [ctx.t("rules", { language, name: actor.name, voice: actor.voice || actor.name })];
  if (actor.background && actor.background !== actor.voice) parts.push(`Background: ${clip(actor.background, 500)}`);
  if (actor.rules.length > 0) parts.push(`Rules: ${clip(actor.rules.join("; "), 500)}`);
  if (actor.secrets.length > 0) {
    parts.push(ctx.t("private_secrets", { name: actor.name, list: clip(actor.secrets.join("; "), 600) }));
  }
  if (ctx.settings.world) parts.push(ctx.settings.world);
  return parts.join("\n\n");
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
  const allSummary = await ctx.state.get("summary");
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
  const compactCall = async (messages: Message[]) => (await ctx.use.model.text({ purpose: "compact", preview: false, messages })).text;
  const fmtSummary = { prefix: (ep: { text: string }) => ctx.t("summary_prefix", { summary: ep.text }), ack: ctx.t("summary_ack") };
  const appendTalk = (kind: "actor" | "narrator", speaker: string, message: Message) =>
    (allTalk.push({ kind, speaker, message }), ctx.state.append("talk", { kind, speaker, message }));
  const appendLog = (kind: "news" | "actor" | "narrator", speaker: string, text: string, present?: string[]) => {
    const entry = present ? { kind, speaker, text, present } : { kind, speaker, text };
    log.push(entry);
    return ctx.state.append("log", entry);
  };
  const recordTold = async (kind: "actor" | "narrator", speaker: string, changes: Record<string, string | null>) => {
    if (Object.keys(changes).length === 0) return;
    allTold.push({ kind, speaker, changes });
    await ctx.state.append("told", { kind, speaker, changes });
  };

  const spokenIds = new Set(allTalk.filter((t) => (t.kind ? t.kind === "actor" : !isNarrator(t) && !isNews(t))).map((t) => t.speaker.trim().toLowerCase()));
  const { eligible, scoped } = await eligibleCast(ctx, spokenIds);
  const presentIds = scoped ? eligible.map((a) => a.id) : undefined;
  await appendLog("news", "", news, presentIds);
  if (eligible.length === 0) {
    const msgs = allTalk.filter(isNarrator).map((t) => t.message);
    const navSums = allSummary.filter(isNarrator);
    const compacted = msgs.length > 0 ? await maybeCompactTalk({
      talk: msgs, stored: navSums, compactAt: ctx.settings.compactAt, signal: ctx.signal,
      language: ctx.language, t: (k, v) => ctx.t(k, v), compact: compactCall,
    }) : undefined;
    const freshSys: Message | undefined =
      msgs.length === 0 ? { role: "system", text: [ctx.t("fallback_rules", { language }), ctx.settings.world].filter(Boolean).join("\n\n") } : undefined;
    if (freshSys) msgs.push(freshSys);
    const { text: updates, changes } = speakerFacts(ctx, allTold, isNarrator, factGroups, compacted !== undefined);
    const user: Message = { role: "user", text: updates ? `${news}\n\n[facts]\n${updates}` : news };
    const sent = buildCompactedMessages([...msgs, user], compacted ? [...navSums, compacted] : navSums, fmtSummary);
    const { text } = await ctx.use.model.text({ purpose: "narrate", messages: sent, preview: true });
    if (!text.trim()) throw fail("unavailable", "The model answered nothing", { retryable: true });
    if (compacted) {
      const rec = { kind: "narrator" as const, speaker: "", ...compacted };
      allSummary.push(rec);
      await ctx.state.append("summary", rec);
    }
    if (freshSys) await appendTalk("narrator", "", freshSys);
    await appendTalk("narrator", "", user);
    await appendTalk("narrator", "", { role: "assistant", text });
    await recordTold("narrator", "", changes);
    await appendLog("narrator", "", text, presentIds);
    await ctx.show({ type: "text", text });
    await runTurnHooks(ctx.use.reviewers, ctx.use.after, { before, news, story: text }, () => ctx.show({ type: "text", text: { key: "hook_failed" } }));
    return null;
  }

  const lastSpeaker = await ctx.state.get("lastSpeaker");
  const cursor = await ctx.state.get("cursor");
  const { picked, nextCursor } =
    ctx.settings.strategy === "smart"
      ? await pickSmartSpeakers(ctx, eligible, news, before, ctx.settings.maxSpeakers, lastSpeaker, cursor)
      : pickSpeakers(eligible, news, ctx.settings.maxSpeakers, ctx.settings.strategy, lastSpeaker, cursor);
  const lines: string[] = [];
  let lastSpoke: string | null = null;
  for (const actor of picked) {
    if (ctx.signal.aborted) throw fail("cancelled", "The player stopped it", { retryable: true });
    const matchActor = (e: { kind?: string; speaker: string }) => isActor(e, actor.id);
    const msgs = allTalk.filter(matchActor).map((t) => t.message);
    const actorSums = allSummary.filter(matchActor);
    const compacted = msgs.length > 0 ? await maybeCompactTalk({
      talk: msgs, stored: actorSums, compactAt: ctx.settings.compactAt, signal: ctx.signal,
      language: ctx.language, t: (k, v) => ctx.t(k, v), compact: compactCall, labels: { user: "Scene", assistant: actor.name },
    }) : undefined;
    const freshSys: Message | undefined = msgs.length === 0 ? { role: "system", text: buildActorSystem(ctx, language, actor) } : undefined;
    if (freshSys) msgs.push(freshSys);
    const { text: updates, changes } = speakerFacts(ctx, allTold, matchActor, factGroups, compacted !== undefined);
    const missedEntries = log
      .slice(heard[actor.id] ?? 0)
      .filter((e) => !matchActor(e) && (!e.present || e.present.includes(actor.id)))
      .map((e) => e.text);
    const missed = missedEntries.length > 0 ? await compactBacklog({
      entries: missedEntries, compactAt: ctx.settings.compactAt, signal: ctx.signal,
      language: ctx.language, t: (k, v) => ctx.t(k, v), compact: compactCall,
    }) : "";
    const user: Message = { role: "user", text: updates ? `${missed || news}\n\n[facts]\n${updates}` : (missed || news) };
    const sent = buildCompactedMessages([...msgs, user], compacted ? [...actorSums, compacted] : actorSums, fmtSummary);
    try {
      const { text } = await ctx.use.model.text({ purpose: "actor", messages: sent, preview: false });
      const clean = text.trim();
      if (!clean) continue;
      const formatted = formatLine(actor.name, clean);
      if (compacted) {
        const rec = { kind: "actor" as const, speaker: actor.id, ...compacted };
        allSummary.push(rec);
        await ctx.state.append("summary", rec);
      }
      if (freshSys) await appendTalk("actor", actor.id, freshSys);
      await appendTalk("actor", actor.id, user);
      await appendTalk("actor", actor.id, { role: "assistant", text: formatted });
      await recordTold("actor", actor.id, changes);
      await appendLog("actor", actor.id, formatted, presentIds);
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
  await runTurnHooks(ctx.use.reviewers, ctx.use.after, { before, news, story: combined }, () => ctx.show({ type: "text", text: { key: "hook_failed" } }));
  return null;
}

function speakerFacts(
  ctx: C,
  allTold: { kind?: "actor" | "narrator"; speaker: string; changes: Record<string, string | null> }[],
  match: (t: { kind?: "actor" | "narrator"; speaker: string }) => boolean,
  factGroups: [string, string][][],
  reset = false,
): { text: string; changes: Record<string, string | null> } {
  const { groups: added, gone, changes } = diffFacts(allTold.filter(match).map((t) => t.changes), factGroups, reset);
  const updates = added.map((g) => g.join("\n"));
  if (gone.length > 0) updates.push(ctx.t("gone", { list: gone.map(([, t]) => (t.length > 80 ? `${t.slice(0, 80)}...` : t)).join(" / ") }));
  return { text: updates.join("\n\n"), changes };
}
