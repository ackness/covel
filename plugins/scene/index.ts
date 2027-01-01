import { z } from "zod";
import { definePlugin, every, fail, toFailure, view, type Ctx, type Text } from "#kernel";
import { activity, requireUnlocked } from "#contracts/activity";
import { changes, createChangeDispatcher, type ChangeNotice } from "#contracts/changes";
import { facts } from "#contracts/facts";
import { scene, type PresentPerson, type SceneState } from "#contracts/scene";
import { readValues, values } from "#contracts/values";
import { signals, watch, type WatchRecord } from "#contracts/watch";

const uniqueIds = (items: { id: string }[]) => new Set(items.map((i) => i.id.toLowerCase())).size === items.length;
const nonEmpty = z.string().trim().min(1);
const img = z.string().min(1);
const SAFE_IMAGE = /^(?:asset-[a-z0-9]{4,32}|[\w-]+\/[\w-]+(?:\.[\w-]+)*\.(?:webp|png|jpg|jpeg))$/;
const checkImg = (ref: string) => { if (!SAFE_IMAGE.test(ref)) throw fail("invalid_input", "expected 'world/file.{webp,png,jpg}' or 'asset-...'"); return ref; };

const placeSchema = z.strictObject({
  id: nonEmpty.describe("Stable place id"),
  name: nonEmpty.describe("Display name of the place"),
  aliases: z.array(nonEmpty).default([]).describe("Other names for this place"),
  about: nonEmpty.optional().describe("Short description of the place"),
  image: img.optional().describe("Default backdrop image"),
  foreground: img.optional().describe("Optional transparent foreground layer rendered in front of cast"),
  images: z.array(z.strictObject({ id: nonEmpty, image: img, foreground: img.optional() })).default([]).describe("Backdrop images by time of day"),
  mood: nonEmpty.optional().describe("Default mood when entering this place"),
}).refine(({ images }) => uniqueIds(images), "place images must have unique ids");

const personSchema = z.strictObject({
  id: nonEmpty.describe("Stable character id"),
  name: nonEmpty.describe("Display name"),
  aliases: z.array(nonEmpty).default([]).describe("Other names or short forms"),
  about: nonEmpty.optional().describe("Short role or description"),
  image: img.optional().describe("Default portrait image"),
  expressions: z.array(z.strictObject({ id: nonEmpty, name: nonEmpty.optional(), image: img })).default([]).describe("Portrait images by expression"),
}).refine(({ expressions }) => uniqueIds(expressions), "character expressions must have unique ids");

const settings = z.strictObject({
  places: z.array(placeSchema).default([]).meta({ description: "Places and backdrops for the stage", grows: true }),
  cast: z.array(personSchema).default([]).meta({ description: "Characters and portraits for the stage", grows: true }),
  times: z.array(z.strictObject({ id: nonEmpty, match: z.array(nonEmpty).min(1) })).default([]).describe("Optional mapping from custom clock part names to backdrop keys"),
  start: z.strictObject({
    place: nonEmpty.optional().describe("Starting place id; defaults to the first declared place"),
    present: z.array(nonEmpty).default([]).describe("Starting character ids present in the scene"),
    mood: nonEmpty.optional().describe("Starting mood"),
    timeOfDay: nonEmpty.optional().describe("Fallback time of day when official.time is off"),
  }).default({ present: [] }),
})
  .refine(({ places }) => uniqueIds(places), "places must have unique ids")
  .refine(({ cast }) => uniqueIds(cast), "cast must have unique ids")
  .refine(({ times }) => uniqueIds(times), "times must have unique ids")
  .refine(({ places, start }) => !start.place || !places.length || places.some((p) => p.id === start.place), "start.place must be in places")
  .refine(({ cast, start }) => !cast.length || start.present.every((id) => cast.some((p) => p.id === id)), "start.present must be in cast");

type PlaceDef = z.infer<typeof placeSchema>;
type Stored = { place: string | null; present: string[]; expressions: Record<string, string>; mood: string | null; timeOfDay: string | null };
const uses = { providers: every(values), listeners: every(changes), activities: every(activity), watches: every(watch) };
const placeMediaSchema = z.object({ backdrop: z.string().optional(), foreground: z.string().nullable().optional() });
const castMediaSchema = z.object({ image: z.string().optional(), expressions: z.record(z.string(), z.string()).default({}) });
const state = {
  initialized: z.boolean().default(false),
  place: z.string().nullable().default(null),
  present: z.array(z.string()).default([]),
  expressions: z.record(z.string(), z.string()).default({}),
  mood: z.string().nullable().default(null),
  timeOfDay: z.string().nullable().default(null),
  placeMedia: z.record(z.string(), placeMediaSchema).default({}),
  castMedia: z.record(z.string(), castMediaSchema).default({}),
  pending: z.array(z.int()).default([]),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

const dispatchChanges = createChangeDispatcher("official.scene");

const matchEntry = <T extends { id: string; name: string; aliases: string[] }>(list: T[], query: string) => {
  const lower = query.toLowerCase();
  return (
    list.find((e) => e.id.toLowerCase() === lower) ??
    list.find((e) => e.name.toLowerCase() === lower || e.aliases.some((a) => a.toLowerCase() === lower))
  );
};
const exprLabel = (ctx: C, personId: string, expr?: string) =>
  expr ? ctx.settings.cast.find((p) => p.id === personId)?.expressions.find((e) => e.id === expr)?.name ?? expr : undefined;

async function readStored(ctx: C): Promise<Stored> {
  if (await ctx.state.get("initialized")) {
    const [place, present, expressions, mood, timeOfDay] = await Promise.all([
      ctx.state.get("place"), ctx.state.get("present"), ctx.state.get("expressions"), ctx.state.get("mood"), ctx.state.get("timeOfDay"),
    ]);
    return { place, present, expressions, mood, timeOfDay };
  }
  const { places, start } = ctx.settings;
  const place = start.place ?? places[0]?.id ?? null;
  const first = place ? places.find((p) => p.id === place) : undefined;
  return { place, present: [...new Set(start.present)], expressions: {}, mood: start.mood ?? first?.mood ?? null, timeOfDay: start.timeOfDay ?? null };
}

function resolvePlaceMedia(ctx: C, place: PlaceDef | undefined, timeOfDay: string | null): { backdrop?: string; foreground?: string } {
  if (!place) return {};
  const pick = (key: string) => place.images.find((i) => i.id.toLowerCase() === key.toLowerCase());
  const finish = (v?: { image: string; foreground?: string }) => ({ backdrop: v?.image ?? place.image, foreground: v?.foreground ?? place.foreground });
  if (timeOfDay) {
    const direct = pick(timeOfDay);
    if (direct) return finish(direct);
    const lower = timeOfDay.toLowerCase();
    const rule = ctx.settings.times.find((r) => r.match.some((m) => m.toLowerCase() === lower));
    const canon = rule?.id.toLowerCase()
      ?? (["morning", "afternoon", "evening", "night"] as const).find((k) => lower === k || lower === ctx.t(`part_${k}`).toLowerCase());
    if (canon) {
      const exact = pick(canon);
      if (exact) return finish(exact);
      const group = canon === "morning" || canon === "afternoon" ? "day" : canon === "evening" ? "night" : undefined;
      if (group) return finish(pick(group));
    }
  }
  return finish();
}

// Match canonical ids only. A shared alias or an absence elsewhere cannot exclude another actor.
async function available(ctx: C, place: string | null, people: string[], verify?: readonly string[]) {
  const tracker = ctx.use.watches[0];
  if (!place || !people.length || !tracker) return people;
  const filter = (active: WatchRecord[]) => people.filter(id => !active.some(w => w.target === id && w.absentFrom?.includes(place)));
  const kept = filter(await tracker.list({}));
  if (ctx.caller !== "model" || !verify?.length) return kept;
  const blocked = [...new Set(verify)].filter(id => people.includes(id) && !kept.includes(id));
  let clearedAny = false;
  for (const target of blocked) {
    try { if (await tracker.verifyAbsence({ target, place })) clearedAny = true; }
    catch (error) { if (toFailure(error).code !== "unavailable") throw error; break; }
  }
  return clearedAny ? filter(await tracker.list({})) : kept;
}

function withCast(before: Stored, present: string[]) {
  const expressions = Object.fromEntries(Object.entries(before.expressions).filter(([id]) => present.includes(id)));
  return { ...before, present, expressions };
}

async function currentCast(ctx: C, persist: boolean) {
  const before = await readStored(ctx);
  const present = await available(ctx, before.place, before.present);
  if (present.length === before.present.length) return before;
  const next = withCast(before, present);
  if (persist) await commitState(ctx, before, next);
  return next;
}

async function resolveScene(ctx: C, persist = false): Promise<{ state: SceneState; placeDef?: PlaceDef; fromClock: boolean }> {
  const [stored, placeMedia, castMedia] = await Promise.all([currentCast(ctx, persist), ctx.state.get("placeMedia"), ctx.state.get("castMedia")]);
  const rawPart = (await readValues(ctx.use.providers)).get("part");
  const part = typeof rawPart === "string" ? rawPart : null;
  const timeOfDay = part ?? stored.timeOfDay;
  const placeDef = stored.place ? ctx.settings.places.find((p) => p.id === stored.place) : undefined;
  const present: PresentPerson[] = stored.present.map((id) => {
    const person = ctx.settings.cast.find((p) => p.id === id);
    const over = castMedia[id];
    const expression = stored.expressions[id];
    const exprImg = expression ? (over?.expressions[expression.toLowerCase()] ?? person?.expressions.find((e) => e.id === expression)?.image) : undefined;
    const image = exprImg || over?.image || person?.image;
    return { id, name: person?.name ?? id, aliases: person?.aliases ?? [], ...(image ? { image } : {}), ...(expression ? { expression } : {}) };
  });
  const baseMedia = resolvePlaceMedia(ctx, placeDef, timeOfDay);
  const pOver = stored.place ? placeMedia[stored.place] : undefined;
  const backdrop = pOver?.backdrop ?? baseMedia.backdrop;
  const foreground = pOver?.foreground === null ? undefined : (pOver?.foreground ?? baseMedia.foreground);
  return {
    placeDef,
    fromClock: part !== null,
    state: {
      place: stored.place,
      ...(stored.place ? { placeName: placeDef?.name ?? stored.place } : {}),
      timeOfDay,
      mood: stored.mood,
      ...(backdrop ? { backdrop } : {}),
      ...(foreground ? { foreground } : {}),
      present,
    },
  };
}

function resolvePersonId(ctx: C, query: string): string {
  const { cast } = ctx.settings;
  if (!cast.length) return query;
  const found = matchEntry(cast, query);
  if (!found) throw fail("invalid_input", `Unknown character "${query}"; expected one of: ${cast.map((p) => p.id).join(", ")}`);
  return found.id;
}

async function commitState(ctx: C, before: Stored, next: Stored): Promise<null> {
  if ((await ctx.state.get("initialized")) && JSON.stringify(before) === JSON.stringify(next)) return null;
  await ctx.state.set("initialized", true);
  for (const key of ["place", "present", "expressions", "mood", "timeOfDay"] as const) await ctx.state.set(key, next[key]);
  const events: ChangeNotice[] = [];
  for (const [id, prev, curr] of [["place", before.place ?? "", next.place ?? ""], ["mood", before.mood ?? "", next.mood ?? ""]] as const)
    if (prev !== curr) events.push({ id, before: prev, now: curr });
  await dispatchChanges(ctx, events);
  return null;
}

function summarize(ctx: C, curr: SceneState, forJudge: boolean, showTime: boolean): string {
  const who = curr.present.length
    ? curr.present.map((p) => {
      const base = forJudge ? `${p.id}:${p.name}` : p.name;
      const expr = forJudge ? p.expression : exprLabel(ctx, p.id, p.expression);
      return expr ? `${base} (${expr})` : base;
    }).join(", ")
    : ctx.t("nobody");
  return [
    curr.place && (forJudge ? ctx.t("check_place", { id: curr.place, name: curr.placeName ?? curr.place }) : ctx.t("fact_place", { place: curr.placeName ?? curr.place })),
    showTime && curr.timeOfDay && ctx.t("fact_time", { time: curr.timeOfDay }),
    curr.mood && ctx.t("fact_mood", { mood: curr.mood }),
    ctx.t("fact_present", { people: who }),
  ].filter(Boolean).join(" | ");
}

const sceneCard = (title: string, image: string | undefined, text: string | undefined, rows: { name: Text; value: Text }[], foreground?: string) => ({
  place: "scene" as const,
  block: { type: "card" as const, title, ...(image ? { image } : {}), ...(foreground ? { media: { kind: "image" as const, src: foreground } } : {}), ...(text ? { text } : {}), rows },
});

/** Tracks the current scene, time-of-day backdrop, mood and characters present for stage-capable clients. */
export default definePlugin({ id: "official.scene", uses, state, settings })
  .provide(signals, {
    async changed({ kind, record }, ctx) {
      if ((kind !== "published" && kind !== "updated") || !record.absentFrom) return null;
      const before = await readStored(ctx);
      if (!before.place || !record.absentFrom.includes(before.place) || !before.present.includes(record.target)) return null;
      return commitState(ctx, before, withCast(before, before.present.filter(id => id !== record.target)));
    },
  })
  .provide(values, {
    async values(_, ctx): Promise<Record<string, number | string>> {
      const stored = await readStored(ctx);
      if (!ctx.settings.places.length && !ctx.settings.cast.length && !stored.place && !stored.mood) return {};
      return { place: stored.place ?? "", mood: stored.mood ?? "" };
    },
  })
  .provide(scene, {
    current: async (_, ctx) => (await resolveScene(ctx)).state,
    async move({ place, mood, timeOfDay, present }, ctx) {
      if (ctx.caller === "player") await requireUnlocked(ctx.use.activities);
      const before = await readStored(ctx);
      const { places } = ctx.settings;
      const found = places.length ? matchEntry(places, place) : undefined;
      if (places.length && !found) throw fail("invalid_input", `Unknown place "${place}"; expected one of: ${places.map((p) => p.id).join(", ")}`);
      const nextPlace = found?.id ?? place;
      const moved = nextPlace !== before.place;
      const nextPresent = present !== undefined ? [...new Set(present.map((item) => resolvePersonId(ctx, item)))] : moved ? [] : [...before.present];
      const cast = withCast(before, await available(ctx, nextPlace, nextPresent, present !== undefined ? nextPresent : undefined));
      const nextMood = mood !== undefined ? (mood || null) : moved && found?.mood ? found.mood : before.mood;
      return commitState(ctx, before, { ...cast, place: nextPlace, mood: nextMood, timeOfDay: timeOfDay ?? before.timeOfDay });
    },
    async cast({ enter, leave, expressions, mood }, ctx) {
      const before = await readStored(ctx);
      const entering = enter.map(item => resolvePersonId(ctx, item));
      const present = await available(ctx, before.place, [...new Set([...before.present, ...entering])], entering);
      if (entering.some(id => !present.includes(id))) throw fail("not_allowed", "An ongoing absence prevents entering this place");
      const leaving = new Set(leave.map((item) => resolvePersonId(ctx, item)));
      const next = withCast(before, present.filter(id => !leaving.has(id)));
      for (const [who, expr] of Object.entries(expressions)) {
        const id = resolvePersonId(ctx, who);
        if (!next.present.includes(id)) throw fail("invalid_input", `${id} is not present in the scene`);
        if (!expr) { delete next.expressions[id]; continue; }
        const def = ctx.settings.cast.find((p) => p.id === id);
        if (def?.expressions.length) {
          const low = expr.toLowerCase();
          const found = def.expressions.find((e) => e.id.toLowerCase() === low) ?? def.expressions.find((e) => e.name?.toLowerCase() === low);
          if (!found) throw fail("invalid_input", `Unknown expression "${expr}" for ${id}; expected one of: ${def.expressions.map((e) => e.id).join(", ")}`);
          next.expressions[id] = found.id;
        } else next.expressions[id] = expr;
      }
      return commitState(ctx, before, { ...next, mood: mood !== undefined ? (mood || null) : before.mood });
    },
    async setMedia({ place, backdrop, foreground, person, expression, portrait }, ctx) {
      if (place && (backdrop || foreground !== undefined)) {
        const found = ctx.settings.places.length ? matchEntry(ctx.settings.places, place) : undefined;
        if (ctx.settings.places.length && !found) throw fail("invalid_input", `Unknown place "${place}"`);
        const pid = found?.id ?? place;
        const cur = await ctx.state.get("placeMedia");
        const prev = cur[pid] ?? {};
        await ctx.state.set("placeMedia", { ...cur, [pid]: { ...prev, ...(backdrop ? { backdrop: checkImg(backdrop) } : {}), ...(foreground !== undefined ? { foreground: foreground ? checkImg(foreground) : null } : {}) } });
      }
      if (person && portrait) {
        const cid = resolvePersonId(ctx, person);
        const ref = checkImg(portrait);
        const cur = await ctx.state.get("castMedia");
        const prev = cur[cid] ?? { expressions: {} };
        const next = expression ? { ...prev, expressions: { ...prev.expressions, [expression.toLowerCase()]: ref } } : { ...prev, image: ref };
        await ctx.state.set("castMedia", { ...cur, [cid]: next });
      }
      return null;
    },
  })
  .provide(facts, {
    async tell(_, ctx): Promise<Record<string, string>> {
      const { state: curr, fromClock } = await resolveScene(ctx, true);
      if (!curr.place && !curr.present.length && !curr.mood) return {};
      return { "scene/current": summarize(ctx, curr, false, !fromClock) };
    },
    async check(_, ctx) {
      const { places, cast } = ctx.settings;
      const { state: curr, fromClock } = await resolveScene(ctx);
      if (!places.length && !cast.length && !curr.place && !curr.present.length) return "";
      const fmtExpr = (e: { id: string; name?: string }) => (e.name && e.name !== e.id ? `${e.id}:${e.name}` : e.id);
      const rules = [
        ctx.t("rules"),
        places.length && ctx.t("places_list", { list: places.map((p) => (p.aliases.length ? `${p.id} (${p.name}; ${p.aliases.join(", ")})` : `${p.id} (${p.name})`)).join(", ") }),
        cast.length && ctx.t("cast_list", { list: cast.map((p) => (p.expressions.length ? `${p.id} (${p.name}; ${p.expressions.map(fmtExpr).join("/")})` : `${p.id} (${p.name})`)).join(", ") }),
        cast.length && ctx.t("cast_only"),
      ].filter(Boolean).join("\n");
      return { rules, current: summarize(ctx, curr, true, !fromClock) };
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const { state: curr, placeDef } = await resolveScene(ctx);
      if (!curr.place && !curr.present.length) return [];
      const rows: { name: Text; value: Text }[] = [
        ...(curr.timeOfDay ? [{ name: { key: "time" }, value: curr.timeOfDay }] : []),
        ...(curr.mood ? [{ name: { key: "mood" }, value: curr.mood }] : []),
      ];
      return [
        sceneCard(curr.placeName ?? curr.place ?? "", curr.backdrop, placeDef?.about, rows, curr.foreground),
        ...curr.present.map((person) => {
          const def = ctx.settings.cast.find((p) => p.id === person.id);
          const label = exprLabel(ctx, person.id, person.expression);
          return sceneCard(person.name, person.image, def?.about, label ? [{ name: { key: "expression" }, value: label }] : []);
        }),
      ];
    },
  });
