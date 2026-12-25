import { z } from "zod";
import { definePlugin, every, view, type Ctx } from "#kernel";
import { scene } from "#contracts/scene";
import { readValues, values } from "#contracts/values";

const nonEmpty = z.string().trim().min(1);
const SAFE_ASSET = /^(?:asset-[a-z0-9]{4,32}|[\w-]+\/[\w-]+(?:\.[\w-]+)*\.(?:ogg|mp3|wav|webm))$/i;
const trackSchema = z.strictObject({
  id: nonEmpty.optional(),
  place: nonEmpty.optional().describe("Scene place id or name to match"),
  mood: nonEmpty.optional().describe("Scene mood to match"),
  time: nonEmpty.optional().describe("Time of day to match"),
  asset: nonEmpty.regex(SAFE_ASSET, "expected 'world/file.{ogg,mp3,wav,webm}' or 'asset-...'").describe("Audio file as 'world/file.ogg' or a stored asset id"),
  loop: z.boolean().default(true).describe("Repeat continuously while matched"),
});
const settings = z.strictObject({
  tracks: z
    .array(trackSchema)
    .default([])
    .meta({ description: "Background music tracks matched by scene place, mood, and time of day", grows: true }),
});
type Track = z.infer<typeof trackSchema>;
const uses = { scenes: every(scene), values: every(values) };
type C = Ctx<typeof uses, {}, typeof settings>;

const same = (a: string | null | undefined, b: string) => Boolean(a && a.trim().toLowerCase() === b.trim().toLowerCase());

function pickTrack(tracks: readonly Track[], now: { place?: string | null; placeName?: string; mood?: string | null; time?: string | null }): Track | undefined {
  let best: Track | undefined;
  let bestScore = -1;
  for (const track of tracks) {
    if (track.place && !same(now.place, track.place) && !same(now.placeName, track.place)) continue;
    if (track.mood && !same(now.mood, track.mood)) continue;
    if (track.time && !same(now.time, track.time)) continue;
    const score = (track.place ? 4 : 0) + (track.mood ? 2 : 0) + (track.time ? 1 : 0);
    if (score > bestScore) {
      best = track;
      bestScore = score;
    }
  }
  return best;
}

/** Plays world audio tracks by matching current scene place, mood, and time of day. */
export default definePlugin({ id: "official.music", uses, settings }).provide(view, {
  async show(_, ctx: C) {
    if (ctx.settings.tracks.length === 0) return [];
    const current = await ctx.use.scenes[0]?.current(null);
    let place = current?.place ?? null;
    const placeName = current?.placeName;
    let mood = current?.mood ?? null;
    let time = current?.timeOfDay ?? null;
    if (!current || !time) {
      const vals = await readValues(ctx.use.values);
      const str = (key: string) => (typeof vals.get(key) === "string" ? (vals.get(key) as string) : null);
      place ??= str("scene.place");
      mood ??= str("scene.mood");
      time ??= str("part") ?? str("timeOfDay") ?? str("scene.time");
    }
    const track = pickTrack(ctx.settings.tracks, { place, placeName, mood, time });
    return track ? [{ place: "scene" as const, block: { type: "sound" as const, asset: track.asset, loop: track.loop } }] : [];
  },
});
