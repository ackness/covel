import { z } from "zod";
import { definePlugin, every, fail, view, type Ctx, type Text } from "#kernel";
import { changes } from "#contracts/changes";
import { facts } from "#contracts/facts";
import { scene, type PresentPerson, type SceneState } from "#contracts/scene";
import { readValues, values } from "#contracts/values";

const uniqueIds = (items: { id: string }[]) => new Set(items.map((i) => i.id.toLowerCase())).size === items.length;
const nonEmpty = z.string().trim().min(1);
const img = z.string().min(1);

const placeSchema = z.strictObject({
  id: nonEmpty.describe("Stable place id"),
  name: nonEmpty.describe("Display name of the place"),
  aliases: z.array(nonEmpty).default([]).describe("Other names for this place"),
  about: nonEmpty.optional().describe("Short description of the place"),
  image: img.optional().describe("Default backdrop image"),
  images: z.array(z.strictObject({ id: nonEmpty, image: img })).default([]).describe("Backdrop images by time of day"),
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
const uses = { providers: every(values), listeners: every(changes) };
const state = {
  initialized: z.boolean().default(false),
  place: z.string().nullable().default(null),
  present: z.array(z.string()).default([]),
  expressions: z.record(z.string(), z.string()).default({}),
  mood: z.string().nullable().default(null),
  timeOfDay: z.string().nullable().default(null),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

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

function resolveBackdrop(ctx: C, place: PlaceDef | undefined, timeOfDay: string | null): string | undefined {
  if (!place) return undefined;
  const pick = (key: string) => place.images.find((i) => i.id.toLowerCase() === key.toLowerCase())?.image;
  if (timeOfDay) {
    const direct = pick(timeOfDay);
    if (direct) return direct;
    const lower = timeOfDay.toLowerCase();
    const rule = ctx.settings.times.find((r) => r.match.some((m) => m.toLowerCase() === lower));
    const canon = rule?.id.toLowerCase()
      ?? (["morning", "afternoon", "evening", "night"] as const).find((k) => lower === k || lower === ctx.t(`part_${k}`).toLowerCase());
    if (canon) {
      const exact = pick(canon);
      if (exact) return exact;
      const group = canon === "morning" || canon === "afternoon" ? "day" : canon === "evening" ? "night" : undefined;
      if (group) return pick(group) ?? place.image;
    }
  }
  return place.image;
}

async function resolveScene(ctx: C): Promise<{ state: SceneState; placeDef?: PlaceDef; fromClock: boolean }> {
  const stored = await readStored(ctx);
  const rawPart = (await readValues(ctx.use.providers)).get("part");
  const part = typeof rawPart === "string" ? rawPart : null;
  const timeOfDay = part ?? stored.timeOfDay;
  const placeDef = stored.place ? ctx.settings.places.find((p) => p.id === stored.place) : undefined;
  const present: PresentPerson[] = stored.present.map((id) => {
    const person = ctx.settings.cast.find((p) => p.id === id);
    const expression = stored.expressions[id];
    const image = (person && expression ? person.expressions.find((e) => e.id === expression)?.image : undefined) || person?.image;
    return { id, name: person?.name ?? id, aliases: person?.aliases ?? [], ...(image ? { image } : {}), ...(expression ? { expression } : {}) };
  });
  const backdrop = resolveBackdrop(ctx, placeDef, timeOfDay);
  return {
    placeDef,
    fromClock: part !== null,
    state: {
      place: stored.place,
      ...(stored.place ? { placeName: placeDef?.name ?? stored.place } : {}),
      timeOfDay,
      mood: stored.mood,
      ...(backdrop ? { backdrop } : {}),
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
  for (const [id, prev, curr] of [["place", before.place ?? "", next.place ?? ""], ["mood", before.mood ?? "", next.mood ?? ""]] as const)
    if (prev !== curr) for (const listener of ctx.use.listeners) await listener.changed({ id, before: prev, now: curr });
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

const sceneCard = (title: string, image: string | undefined, text: string | undefined, rows: { name: Text; value: Text }[]) => ({
  place: "scene" as const,
  block: { type: "card" as const, title, ...(image ? { image } : {}), ...(text ? { text } : {}), rows },
});

/** Tracks the current scene, time-of-day backdrop, mood and characters present for stage-capable clients. */
export default definePlugin({ id: "official.scene", uses, state, settings })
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
      const before = await readStored(ctx);
      const { places } = ctx.settings;
      const found = places.length ? matchEntry(places, place) : undefined;
      if (places.length && !found) throw fail("invalid_input", `Unknown place "${place}"; expected one of: ${places.map((p) => p.id).join(", ")}`);
      const nextPlace = found?.id ?? place;
      const moved = nextPlace !== before.place;
      const nextPresent = present !== undefined ? [...new Set(present.map((item) => resolvePersonId(ctx, item)))] : moved ? [] : [...before.present];
      const nextExpressions = Object.fromEntries(Object.entries(before.expressions).filter(([id]) => nextPresent.includes(id)));
      const nextMood = mood !== undefined ? (mood || null) : moved && found?.mood ? found.mood : before.mood;
      return commitState(ctx, before, { place: nextPlace, present: nextPresent, expressions: nextExpressions, mood: nextMood, timeOfDay: timeOfDay ?? before.timeOfDay });
    },
    async cast({ enter, leave, expressions, mood }, ctx) {
      const before = await readStored(ctx);
      const present = [...before.present];
      for (const item of enter) { const id = resolvePersonId(ctx, item); if (!present.includes(id)) present.push(id); }
      const leaving = new Set(leave.map((item) => resolvePersonId(ctx, item)));
      const nextPresent = present.filter((id) => !leaving.has(id));
      const nextExpressions = Object.fromEntries(Object.entries(before.expressions).filter(([id]) => nextPresent.includes(id)));
      for (const [who, expr] of Object.entries(expressions)) {
        const id = resolvePersonId(ctx, who);
        if (!nextPresent.includes(id)) throw fail("invalid_input", `${id} is not present in the scene`);
        if (!expr) { delete nextExpressions[id]; continue; }
        const def = ctx.settings.cast.find((p) => p.id === id);
        if (def?.expressions.length) {
          const low = expr.toLowerCase();
          const found = def.expressions.find((e) => e.id.toLowerCase() === low) ?? def.expressions.find((e) => e.name?.toLowerCase() === low);
          if (!found) throw fail("invalid_input", `Unknown expression "${expr}" for ${id}; expected one of: ${def.expressions.map((e) => e.id).join(", ")}`);
          nextExpressions[id] = found.id;
        } else nextExpressions[id] = expr;
      }
      return commitState(ctx, before, { ...before, present: nextPresent, expressions: nextExpressions, mood: mood !== undefined ? (mood || null) : before.mood });
    },
  })
  .provide(facts, {
    async tell(_, ctx): Promise<Record<string, string>> {
      const { state: curr, fromClock } = await resolveScene(ctx);
      if (!curr.place && !curr.present.length && !curr.mood) return {};
      return { "scene/current": summarize(ctx, curr, false, !fromClock) };
    },
    async check(_, ctx) {
      const { places, cast } = ctx.settings;
      const { state: curr } = await resolveScene(ctx);
      if (!places.length && !cast.length && !curr.place && !curr.present.length) return "";
      const fmtExpr = (e: { id: string; name?: string }) => (e.name && e.name !== e.id ? `${e.id}:${e.name}` : e.id);
      const rules = [
        ctx.t("rules"),
        places.length && ctx.t("places_list", { list: places.map((p) => (p.aliases.length ? `${p.id} (${p.name}; ${p.aliases.join(", ")})` : `${p.id} (${p.name})`)).join(", ") }),
        cast.length && ctx.t("cast_list", { list: cast.map((p) => (p.expressions.length ? `${p.id} (${p.name}; ${p.expressions.map(fmtExpr).join("/")})` : `${p.id} (${p.name})`)).join(", ") }),
      ].filter(Boolean).join("\n");
      return { rules, current: summarize(ctx, curr, true, true) };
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
        sceneCard(curr.placeName ?? curr.place ?? "", curr.backdrop, placeDef?.about, rows),
        ...curr.present.map((person) => {
          const def = ctx.settings.cast.find((p) => p.id === person.id);
          const label = exprLabel(ctx, person.id, person.expression);
          return sceneCard(person.name, person.image, def?.about, label ? [{ name: { key: "expression" }, value: label }] : []);
        }),
      ];
    },
  });
