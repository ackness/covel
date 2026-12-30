import { z } from "zod";
import { appendOnly, definePlugin, every, fail, keyed, main, toFailure, view, type Ctx } from "#kernel";
import { activity } from "#contracts/activity";
import { checkAction } from "#contracts/adjudicate";
import { clipText } from "#contracts/agent";
import { compactAtSchema, compactRetry, episodeSummarySchema } from "#contracts/compaction";
import { decision } from "#contracts/decision";
import { history, projectPlayerPrompt, searchHistoryTurns, type HistoryTurn } from "#contracts/history";
import { lore, type LoreProfile } from "#contracts/lore";
import { languageName, messageSchema, type Message } from "#contracts/model";
import { narration } from "#contracts/narration";
import { collectFacts, factUpdates, finishPassage, generatePassage, narrationMethods, runNarration, standardNarratorUses, userMessage } from "#contracts/narrator";
import { handleOpeningPick, handleOpeningRespond, handleOpeningTakeOver, opening, openingFocusIfAwaiting, openingsSchema, type Opening } from "#contracts/opening";
import { scene } from "#contracts/scene";

const actorSchema = z.strictObject({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  aliases: z.array(z.string().trim().min(1)).default([]),
  voice: z.string().trim().min(1).describe("Character personality, voice, and motivation"),
  rules: z.array(z.string().trim().min(1)).default([]).describe("Roleplay rules for this character"),
  secrets: z.array(z.string().trim().min(1)).default([]).describe("Private knowledge or hidden agenda known only to this character"),
});
type ResolvedActor = z.output<typeof actorSchema> & { background?: string };

const uses = { ...standardNarratorUses, scenes: every(scene), lores: every(lore), decisions: every(decision) };
const state = {
  // Per-character append-only histories preserve provider prompt prefixes; `kind` isolates internal markers from character ids.
  talk: appendOnly(z.object({ kind: z.enum(["actor", "narrator"]).optional(), speaker: z.string(), message: messageSchema })),
  log: appendOnly(z.object({
    kind: z.enum(["news", "actor", "narrator"]).optional(),
    speaker: z.string(), text: z.string(),
    present: z.array(z.string()).optional(), place: z.string().optional(),
  })),
  told: appendOnly(z.object({ kind: z.enum(["actor", "narrator"]).optional(), speaker: z.string(), changes: z.record(z.string(), z.string().nullable()) })),
  witnesses: keyed(z.object({ text: z.string(), ids: z.array(z.string()).nullable() })),
  witnessed: z.boolean().default(false),
  summary: appendOnly(episodeSummarySchema.extend({ kind: z.enum(["actor", "narrator"]), speaker: z.string() })),
  compactRetry,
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
const norm = (s: string) => s.trim().toLowerCase();
const optional = <T>(call: Promise<T>): Promise<T | undefined> => call.catch((e) => (toFailure(e).code === "unavailable" ? undefined : Promise.reject(e)));
const same = (a: string, b: string) => norm(a) === norm(b);
const uniq = (xs: readonly string[]) => xs.filter((x, i) => x.trim() && xs.findIndex((y) => same(x, y)) === i);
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
  .provide(narration, narrationMethods("official.narrator-cast"))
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

const seedOpening = (ctx: C, chosen: Opening): Promise<null> => runNarration(ctx.signal, async () => {
  for (const keeper of ctx.use.plots) await keeper.settle(null);
  const news = '[event] {"reason":"start"}';
  const factGroups = await collectFacts(ctx, news, "");
  const place = (await ctx.use.scenes[0]?.current(null))?.place ?? undefined;
  const { eligible, scoped } = await eligibleCast(ctx);
  const presentIds = scoped ? eligible.map((a) => a.id) : undefined;
  const entry = (kind: "news" | "narrator", text: string) =>
    ({ kind, speaker: "", text, ...(presentIds && { present: presentIds }), ...(place && { place }) });
  await ctx.state.append("log", entry("news", news));
  await ctx.state.append("log", entry("narrator", chosen.text));
  await witnessFacts(ctx, factGroups, news, [], presentIds, undefined, true);
  if (eligible.length === 0) {
    const { text: updates, changes } = factUpdates(ctx, [], factGroups);
    await ctx.state.append("talk", { kind: "narrator", speaker: "", message: systemMessage(ctx) });
    await ctx.state.append("talk", { kind: "narrator", speaker: "", message: userMessage(news, updates) });
    await ctx.state.append("talk", { kind: "narrator", speaker: "", message: { role: "assistant", text: chosen.text } });
    if (Object.keys(changes).length > 0) await ctx.state.append("told", { kind: "narrator", speaker: "", changes });
  }
  await ctx.show({ type: "text", text: chosen.text });
  return null;
});

function matchLore(
  profiles: LoreProfile[], ids: readonly string[], names: readonly string[],
  reservedProfileIds: ReadonlySet<string>, usedProfileIds: Set<string>,
): LoreProfile | undefined {
  const byId = profiles.find((l) => !usedProfileIds.has(norm(l.id)) && ids.some((id) => same(l.id, id)));
  const byName = byId ? [] : profiles.filter(
    (l) => !usedProfileIds.has(norm(l.id)) && !reservedProfileIds.has(norm(l.id)) && names.some((n) => same(l.name, n)),
  );
  const hit = byId ?? (byName.length === 1 ? byName[0] : undefined);
  if (hit) usedProfileIds.add(norm(hit.id));
  return hit;
}

async function eligibleCast(ctx: C, spokenIds: ReadonlySet<string> = new Set()): Promise<{ eligible: ResolvedActor[]; scoped: boolean }> {
  const profiles: LoreProfile[] = [];
  for (const lorePlugin of ctx.use.lores) profiles.push(...(await lorePlugin.profiles({})));
  const usedProfileIds = new Set<string>();
  const buildActor = (
    id: string, name: string, aliases: readonly string[], profile: LoreProfile | undefined,
    actor?: z.output<typeof actorSchema>, fallbackVoice = "",
  ): ResolvedActor => {
    const voice = actor?.voice || profile?.voice || profile?.text || fallbackVoice;
    const background = profile?.text && profile.text !== voice ? profile.text : undefined;
    return {
      id, name, aliases: uniq([...aliases, ...(profile?.keys ?? [])]), voice,
      ...(background ? { background } : {}),
      rules: uniq([...(actor?.rules ?? []), ...(profile?.rules ?? [])]),
      secrets: uniq([...(actor?.secrets ?? []), ...(profile?.secrets ?? [])]),
    };
  };

  const scenePlugin = ctx.use.scenes[0];
  if (!scenePlugin) {
    const reserved = new Set(ctx.settings.cast.map((c) => norm(c.id)));
    return {
      scoped: false,
      eligible: ctx.settings.cast.map((c) =>
        buildActor(c.id, c.name, c.aliases, matchLore(profiles, [c.id], [c.name], reserved, usedProfileIds), c),
      ),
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
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    const name = found?.name ?? p.name;
    const profile = matchLore(profiles, found ? uniq([p.id, found.id]) : [p.id], uniq([name, p.name]), reserved, usedProfileIds);
    out.push(buildActor(p.id, name, [...(found?.aliases ?? []), ...p.aliases], profile, found, p.expression ?? ""));
  }
  return { scoped: true, eligible: out };
}

function cursorAfter(eligible: ResolvedActor[], picked: ResolvedActor[]) {
  const last = picked.at(-1);
  const index = last ? eligible.indexOf(last) : -1;
  return index < 0 ? 0 : (index + 1) % eligible.length;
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
    for (const { actor } of hits) if (picked.length < limit) { picked.push(actor); chosen.add(actor.id); }
  }
  const start = eligible.length > 0 ? cursor % eligible.length : 0;
  const order = Array.from({ length: eligible.length }, (_, i) => (start + i) % eligible.length);
  if (eligible.length > 1 && lastSpeaker) order.sort((a, b) => Number(eligible[a]!.id === lastSpeaker) - Number(eligible[b]!.id === lastSpeaker));
  for (const idx of order) {
    if (picked.length >= limit) break;
    const actor = eligible[idx]!;
    if (!chosen.has(actor.id)) { picked.push(actor); chosen.add(actor.id); }
  }
  return { picked, nextCursor: cursorAfter(eligible, picked) };
}

async function pickSmartSpeakers(
  ctx: C, eligible: ResolvedActor[], news: string, before: string,
  maxSpeakers: number, lastSpeaker: string | null, cursor: number,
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
        return { picked, nextCursor: cursorAfter(eligible, picked) };
      }
    } catch (error) {
      if (ctx.signal.aborted) throw error;
    }
  }
  return pickSpeakers(eligible, news, maxSpeakers, "mention", lastSpeaker, cursor);
}

function systemMessage(ctx: C, actor?: ResolvedActor): Message {
  const language = languageName(ctx.language);
  if (!actor) return { role: "system", text: [ctx.t("fallback_rules", { language }), ctx.settings.world].filter(Boolean).join("\n\n") };
  const parts = [ctx.t("rules", { language, name: actor.name, voice: actor.voice || actor.name })];
  if (actor.background && actor.background !== actor.voice) parts.push(`Background: ${clipText(actor.background, 500)}`);
  if (actor.rules.length > 0) parts.push(`Rules: ${clipText(actor.rules.join("; "), 500)}`);
  if (actor.secrets.length > 0) {
    parts.push(ctx.t("private_secrets", { name: actor.name, list: clipText(actor.secrets.join("; "), 600) }));
  }
  if (ctx.settings.world) parts.push(ctx.settings.world);
  return { role: "system", text: parts.join("\n\n") };
}

function stripSpeaker(name: string, raw: string): string {
  const text = raw.trim(), low = text.toLowerCase(), n = name.toLowerCase();
  return low.startsWith(`${n}:`) || low.startsWith(`${n}\uff1a`) ? text.slice(name.length + 1).trim() : text;
}

const formatLine = (name: string, raw: string): string => `${name}: ${stripSpeaker(name, raw)}`;

/** Track each version separately, including silent witnesses. Null marks a shared starting fact. */
async function witnessFacts(
  ctx: C,
  groups: [string, string][][],
  news: string,
  allTold: readonly { kind?: string; speaker: string; changes: Record<string, string | null> }[],
  sceneIds?: string[],
  earlier?: string[],
  samePlace = true,
) {
  const known = new Map(Object.entries(await ctx.state.get("witnesses")));
  if (!sceneIds && !known.size) return;
  const present = sceneIds ?? ctx.settings.cast.map((a) => a.id);
  const shared = (ids: string[] | null) => !ids || present.every((who) => ids.includes(who));
  const pending = new Map(groups.flat());
  // Seed witnesses once when upgrading saves recorded before per-fact tracking existed.
  if (!(await ctx.state.get("witnessed"))) {
    await ctx.state.set("witnessed", true);
    if (known.size === 0 && allTold.length > 0) {
      const byActor = new Map<string, Map<string, string | null>>();
      for (const row of allTold) {
        if (isNarrator(row)) continue;
        let seen = byActor.get(row.speaker);
        if (!seen) byActor.set(row.speaker, seen = new Map());
        for (const [id, val] of Object.entries(row.changes)) seen.set(id, val);
      }
      for (const [id, text] of pending) {
        if (id === "time" || id === "scene/current" || id.startsWith("sheet/rule/")) continue;
        const seenBy = [...byActor.entries()].filter(([, m]) => m.get(id) === text).map(([who]) => who);
        if (seenBy.length > 0) {
          known.set(id, { text, ids: seenBy });
          await ctx.state.put("witnesses", id, { text, ids: seenBy });
        }
      }
    }
  }
  for (const id of known.keys()) if (!pending.has(id)) await ctx.state.del("witnesses", id);
  for (const [id, text] of pending) {
    const old = known.get(id);
    if (id === "time" || id === "scene/current" || id.startsWith("sheet/rule/")) pending.delete(id);
    else if (old?.text === text && shared(old.ids)) pending.delete(id);
  }

  async function hear(line: string) {
    if (!pending.size) return;
    const mentioned = new Set<string>();
    let hasMatcher = false;
    for (const provider of ctx.use.lores) {
      const hits = await optional(provider.match!(line));
      if (!hits) continue;
      hasMatcher = true;
      for (const id of hits) mentioned.add(id);
    }
    for (const [id, text] of pending) {
      const old = known.get(id);
      const isLore = id.startsWith("lore/") && hasMatcher;
      const reviewed = /^(?:lore\/dyn|memory|relations|watch|sheet)\/|^items$|^plot(?:\/|$)/.test(id);
      const locationTriggered = !samePlace && /^(?:plot(?:\/|$)|(?:scene|atlas)\/)/.test(id);
      const retold = isLore ? mentioned.has(id) : text.length > 0 && line.includes(text);
      let ids: string[] | null = present;
      if (old?.text === text) {
        if (!retold || !old.ids) continue;
        ids = old.ids;
      } else if (earlier && !locationTriggered && (reviewed || (isLore && !retold))) {
        // Facts newly created or changed by the prior turn's review/after stay with its witnesses.
        ids = earlier;
      } else if (!earlier && !isLore && !id.startsWith("scene/")) ids = null;
      if (ids && retold && !shared(ids)) ids = [...new Set([...ids, ...present])];
      if (shared(ids)) pending.delete(id);
      known.set(id, { text, ids });
      await ctx.state.put("witnesses", id, { text, ids });
    }
  }
  await hear(news);
  return {
    hear,
    forActors: (actors: ResolvedActor[]) => groups.map((group) =>
      group.filter(([id]) => actors.every((a) => known.get(id)?.ids?.includes(a.id) ?? true))),
  };
}

const tell = (ctx: C, news: string): Promise<null> => runNarration(ctx.signal, async () => {
  await ctx.emit("narration", "generating_story");
  const allTalk = await ctx.state.get("talk");
  const allTold = await ctx.state.get("told");
  const allSummary = await ctx.state.get("summary");
  const log = await ctx.state.get("log");
  const heard = { ...(await ctx.state.get("heard")) };
  const before = log.slice(log.findLastIndex(isNews) + 1).map((entry) => entry.text).join("\n\n");
  for (const keeper of ctx.use.plots) await keeper.settle(null);
  const factGroups = await collectFacts(ctx, news, before);
  const turn = log.reduce((count, entry) => isNews(entry) ? count + 1 : count, 0);
  const spokenIds = new Set(allTalk.filter((t) => !isNarrator(t) && !isNews(t)).map((t) => norm(t.speaker)));
  const place = (await ctx.use.scenes[0]?.current(null))?.place ?? undefined;
  const { eligible, scoped } = await eligibleCast(ctx, spokenIds);
  const present = scoped ? eligible.map((a) => a.id) : undefined;
  const lastLog = log.at(-1);
  const samePlace = !place || !lastLog?.place || place === lastLog.place;
  const witnesses = await witnessFacts(ctx, factGroups, news, allTold, present, lastLog?.present, samePlace);
  const appendLog = async (kind: "news" | "actor" | "narrator", speaker: string, text: string) => {
    const entry = { kind, speaker, text, ...(present && { present }), ...(place && { place }) };
    log.push(entry);
    await ctx.state.append("log", entry);
  };
  await appendLog("news", "", news);

  async function speak(actor?: ResolvedActor) {
    const kind = actor ? "actor" : "narrator", speaker = actor?.id ?? "";
    const match = actor ? (e: { kind?: string; speaker: string }) => isActor(e, speaker) : isNarrator;
    const talk = allTalk.filter(match).map((t) => t.message);
    const previous = allTold.filter(match).map((t) => t.changes);
    const fresh = talk.length === 0;
    if (fresh) talk.push(systemMessage(ctx, actor));
    const missed: string[] = [];
    let away = 0, seen = !fresh;
    const backlog = actor ? log.slice(heard[speaker] ?? 0) : [];
    for (const e of backlog) {
      if (e.present && !e.present.includes(speaker)) {
        if (seen && isNews(e)) away++;
        continue;
      }
      seen = true;
      if (!match(e)) missed.push(e.text);
    }
    const groups = actor && witnesses ? witnesses.forActors([actor]) : factGroups;
    const { text, user, changes, compacted } = await generatePassage(ctx, {
      talk, stored: allSummary.filter(match), compactAt: ctx.settings.compactAt, news, turn, ruling,
      facts: (reset) => {
        const updates = factUpdates(ctx, previous, groups, reset);
        if (away) updates.text = [ctx.t("returning", { count: away }), updates.text].filter(Boolean).join("\n");
        return updates;
      },
      ...(actor ? { actor: { id: speaker, missed }, labels: { user: "Scene", assistant: actor.name } } : {}),
    });
    const line = actor ? formatLine(actor.name, text) : text;
    if (compacted) await ctx.state.append("summary", { kind, speaker, ...compacted });
    if (fresh) await ctx.state.append("talk", { kind, speaker, message: talk[0]! });
    await ctx.state.append("talk", { kind, speaker, message: user });
    await ctx.state.append("talk", { kind, speaker, message: { role: "assistant", text: line } });
    if (Object.keys(changes).length) await ctx.state.append("told", { kind, speaker, changes });
    await appendLog(kind, speaker, line);
    return { line, raw: text };
  }
  async function finish(story: string) {
    await finishPassage(ctx, { before, news, story }, undefined, ruling);
    if (!present) return null;
    const destination = (await ctx.use.scenes[0]?.current(null))?.place;
    const known = new Map(Object.entries(await ctx.state.get("witnesses")));
    for (const p of ctx.use.plots) {
      const current = await optional(p.facts!(null));
      if (!current) continue;
      for (const [id, text] of Object.entries(current.facts)) {
        if (known.get(id)?.text === text) continue;
        const arrival = current.arrivals[id];
        // Let the next scene learn its own arrivals, never a clue from the previous scene.
        if (arrival && arrival === destination && destination !== place) continue;
        await ctx.state.put("witnesses", id, { text, ids: arrival ? [] : present });
      }
    }
    return null;
  }
  const lastSpeaker = await ctx.state.get("lastSpeaker");
  const cursor = await ctx.state.get("cursor");
  const { picked, nextCursor } =
    ctx.settings.strategy === "smart"
      ? await pickSmartSpeakers(ctx, eligible, news, before, ctx.settings.maxSpeakers, lastSpeaker, cursor)
      : pickSpeakers(eligible, news, ctx.settings.maxSpeakers, ctx.settings.strategy, lastSpeaker, cursor);
  const sharedBefore = samePlace && picked.every((a) => lastLog?.present?.includes(a.id)) ? before : "";
  const ruling = ctx.use.adjudicators.length && news.startsWith("[player]")
    ? await checkAction(ctx, news, sharedBefore, witnesses?.forActors(picked) ?? factGroups)
    : null;
  if (!picked.length) return finish((await speak()).line);

  const lines: string[] = [];
  const spokenTexts: string[] = [];
  let lastSpoke: string | null = null;
  for (const actor of picked) {
    if (ctx.signal.aborted) throw fail("cancelled", "The player stopped it", { retryable: true });
    let spoken: { line: string; raw: string };
    try {
      spoken = await speak(actor);
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      continue;
    }
    lines.push(spoken.line);
    spokenTexts.push(stripSpeaker(actor.name, spoken.raw));
    await witnesses?.hear([news, ...spokenTexts].join("\n"));
    heard[actor.id] = log.length;
    lastSpoke = actor.id;
  }
  if (ctx.signal.aborted) throw fail("cancelled", "The player stopped it", { retryable: true });
  if (lines.length === 0) throw fail("unavailable", "No character answered", { retryable: true });

  await ctx.state.set("heard", heard);
  await ctx.state.set("lastSpeaker", lastSpoke);
  await ctx.state.set("cursor", nextCursor);
  return finish(lines.join("\n\n"));
});
