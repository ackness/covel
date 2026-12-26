import { z } from "zod";
import { definePlugin, every, fail, view, type Ctx } from "#kernel";
import { facts } from "#contracts/facts";
import { music, type MusicState } from "#contracts/music";
import { scene } from "#contracts/scene";
import { readValues, values } from "#contracts/values";

const nonEmpty = z.string().trim().min(1);
const SAFE_ASSET = /^(?:asset-[a-z0-9]{4,32}|[\w-]+\/[\w-]+(?:\.[\w-]+)*\.(?:ogg|mp3|wav|webm))$/;
const trackSchema = z.strictObject({
  id: nonEmpty.optional(),
  title: nonEmpty.optional().describe("Optional display title for players and agents"),
  place: nonEmpty.optional().describe("Scene place id or name to match"),
  mood: nonEmpty.optional().describe("Scene mood to match"),
  time: nonEmpty.optional().describe("Time of day to match"),
  tags: z.array(nonEmpty).max(16).default([]).describe("Semantic tags for agent or player track selection"),
  asset: nonEmpty.regex(SAFE_ASSET, "expected 'world/file.{ogg,mp3,wav,webm}' or 'asset-...'").describe("Audio file as 'world/file.ogg' or a stored asset id"),
  loop: z.boolean().default(true).describe("Repeat continuously while matched"),
});
const settings = z.strictObject({
  tracks: z.array(trackSchema).default([]).meta({ description: "Background music tracks matched by scene place, mood, time of day, or tags", grows: true }),
}).superRefine(({ tracks }, issue) => {
  const seen = new Set<string>();
  tracks.forEach((t, i) => {
    const id = (t.id ?? `track-${i + 1}`).trim().toLowerCase();
    if (seen.has(id)) issue.addIssue({ code: "custom", message: `duplicate track id "${id}"` });
    seen.add(id);
  });
});
type Track = z.infer<typeof trackSchema>;
const state = {
  mode: z.enum(["auto", "manual", "muted"]).default("auto"),
  override: z.string().nullable().default(null),
  pinned: z.boolean().default(false),
  runtimeTracks: z.array(trackSchema).default([]),
};
const uses = { scenes: every(scene), values: every(values) };
type C = Ctx<typeof uses, typeof state, typeof settings>;

const same = (a: string | null | undefined, b: string) => Boolean(a && a.trim().toLowerCase() === b.trim().toLowerCase());
const trackId = (track: Track, idx: number) => track.id ?? `track-${idx + 1}`;
async function allTracks(ctx: C): Promise<Track[]> {
  const base: Track[] = ctx.settings.tracks.map((t, i) => ({ ...t, id: trackId(t, i) }));
  const extra = await ctx.state.get("runtimeTracks");
  if (!extra.length) return base;
  for (const t of extra) {
    const idx = t.id ? base.findIndex((o) => same(o.id, t.id!)) : -1;
    if (idx >= 0) base[idx] = t; else base.push(t);
  }
  return base;
}

function pickTrack(tracks: readonly Track[], now: { place?: string | null; placeName?: string; mood?: string | null; time?: string | null }) {
  let best: { id: string; track: Track } | undefined;
  let bestScore = -1;
  for (let i = 0; i < tracks.length; i++) {
    const track = tracks[i]!;
    if (track.place && !same(now.place, track.place) && !same(now.placeName, track.place)) continue;
    if (track.mood && !same(now.mood, track.mood)) continue;
    if (track.time && !same(now.time, track.time)) continue;
    const score = (track.place ? 4 : 0) + (track.mood ? 2 : 0) + (track.time ? 1 : 0);
    if (score > bestScore) (best = { id: trackId(track, i), track }, bestScore = score);
  }
  return best;
}

function findTrack(tracks: readonly Track[], query: { track?: string; tag?: string }, once: boolean) {
  const indexed = tracks.map((track, i) => ({ id: trackId(track, i), track }));
  if (query.track) return indexed.find((x) => same(x.id, query.track!)) ?? indexed.find((x) => same(x.track.title, query.track!));
  if (!query.tag) return undefined;
  const hits = indexed.filter(({ track }) => track.tags.some((g) => same(g, query.tag!)) || same(track.mood, query.tag!) || same(track.place, query.tag!));
  return hits.find((x) => x.track.loop === !once) ?? hits[0];
}

async function resolveMusic(ctx: C): Promise<MusicState> {
  const [tracks, mode, override, pinned] = await Promise.all([allTracks(ctx), ctx.state.get("mode"), ctx.state.get("override"), ctx.state.get("pinned")]);
  const catalog = tracks.map((t, i) => ({
    id: trackId(t, i), ...(t.title ? { title: t.title } : {}), ...(t.place ? { place: t.place } : {}),
    ...(t.mood ? { mood: t.mood } : {}), ...(t.time ? { time: t.time } : {}), tags: t.tags, loop: t.loop,
  }));
  if (tracks.length === 0 || mode === "muted") return { mode, track: null, asset: null, loop: false, pinned, tracks: catalog };
  if (mode === "manual" && override) {
    const manual = findTrack(tracks, { track: override }, false);
    if (manual) return { mode, track: manual.id, asset: manual.track.asset, loop: manual.track.loop, pinned, tracks: catalog };
  }
  const current = await ctx.use.scenes[0]?.current(null);
  let place = current?.place ?? null, mood = current?.mood ?? null, time = current?.timeOfDay ?? null;
  if (!current || !time) {
    const vals = await readValues(ctx.use.values);
    const str = (key: string) => (typeof vals.get(key) === "string" ? (vals.get(key) as string) : null);
    place ??= str("scene.place"); mood ??= str("scene.mood"); time ??= str("part") ?? str("timeOfDay") ?? str("scene.time");
  }
  const picked = pickTrack(tracks, { place, placeName: current?.placeName, mood, time });
  return { mode: mode === "manual" ? "auto" : mode, track: picked?.id ?? null, asset: picked?.track.asset ?? null, loop: picked?.track.loop ?? false, pinned, tracks: catalog };
}

/** Plays world audio tracks automatically by scene/mood/time or via player/agent music@1 controls (never volume). */
export default definePlugin({ id: "official.music", uses, state, settings })
  .provide(music, {
    current: (_, ctx: C) => resolveMusic(ctx),
    async control(input, ctx: C) {
      if (input.mode === "auto") return (await ctx.state.set("mode", "auto"), await ctx.state.set("override", null), await ctx.state.set("pinned", false), null);
      if (input.mode === "muted") return (await ctx.state.set("mode", "muted"), await ctx.state.set("override", null), await ctx.state.set("pinned", true), null);
      const hit = findTrack(await allTracks(ctx), { track: input.track }, false);
      if (!hit) throw fail("invalid_input", "No configured music track matches that id or tag");
      if (!hit.track.loop) return (await ctx.show({ type: "sound", asset: hit.track.asset, loop: false }), null);
      await ctx.state.set("mode", "manual");
      await ctx.state.set("override", hit.id);
      await ctx.state.set("pinned", true);
      return null;
    },
    async play(input, ctx: C) {
      const hit = findTrack(await allTracks(ctx), input, input.once);
      if (!hit) throw fail("invalid_input", "No configured music track matches that id or tag");
      const [pinned, mode] = await Promise.all([ctx.state.get("pinned"), ctx.state.get("mode")]);
      if (input.once || !hit.track.loop) {
        if (pinned && mode === "muted") return null;
        return (await ctx.show({ type: "sound", asset: hit.track.asset, loop: false }), null);
      }
      if (pinned) return null;
      await ctx.state.set("mode", "manual");
      await ctx.state.set("override", hit.id);
      return null;
    },
    async auto(_, ctx: C) { if (await ctx.state.get("pinned")) return null; await ctx.state.set("mode", "auto"); await ctx.state.set("override", null); return null; },
    async silence(_, ctx: C) { if (await ctx.state.get("pinned")) return null; await ctx.state.set("mode", "muted"); await ctx.state.set("override", null); return null; },
    async register(input, ctx: C) {
      const parsed = trackSchema.safeParse({ id: input.id, asset: input.asset, ...(input.title ? { title: input.title } : {}), ...(input.place ? { place: input.place } : {}), ...(input.mood ? { mood: input.mood } : {}), ...(input.time ? { time: input.time } : {}), tags: input.tags, loop: input.loop });
      if (!parsed.success) throw fail("invalid_input", parsed.error.issues[0]?.message ?? "Invalid track");
      const cur = await ctx.state.get("runtimeTracks");
      await ctx.state.set("runtimeTracks", [...cur.filter((t) => !same(t.id, input.id)), parsed.data]);
      if (input.play && !(await ctx.state.get("pinned"))) {
        if (!parsed.data.loop) await ctx.show({ type: "sound", asset: parsed.data.asset, loop: false });
        else { await ctx.state.set("mode", "manual"); await ctx.state.set("override", input.id); }
      }
      return null;
    },
  })
  .provide(facts, {
    tell: async () => ({}),
    async check(_, ctx: C) {
      const st = await resolveMusic(ctx);
      if (st.tracks.length === 0 || st.pinned) return "";
      const list = st.tracks.map((t) => {
        const meta = [t.title, t.place && `place=${t.place}`, t.mood && `mood=${t.mood}`, t.time && `time=${t.time}`, t.tags.length && `tags=${t.tags.join(",")}`, !t.loop && "once"].filter(Boolean);
        return `- ${t.id}${meta.length ? ` (${meta.join("; ")})` : ""}`;
      }).join("\n");
      return { rules: ctx.t("rules"), current: `[Music] mode=${st.mode}${st.track ? ` playing=${st.track}` : ""}\n${list}` };
    },
  })
  .provide(view, {
    async show(_, ctx: C) {
      const st = await resolveMusic(ctx);
      return st.asset ? [{ place: "scene" as const, block: { type: "sound" as const, asset: st.asset, loop: st.loop } }] : [];
    },
  });
