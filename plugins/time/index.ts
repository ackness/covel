import { z } from "zod";
import { definePlugin, every, fail, view, type Ctx, type Text } from "#kernel";
import { after } from "#contracts/after";
import { changes, createChangeDispatcher, type ChangeNotice } from "#contracts/changes";
import { facts } from "#contracts/facts";
import { time } from "#contracts/time";
import { values } from "#contracts/values";

const countsTurn = (news: string) => news.startsWith("[player]") || news.startsWith("[gm]");
const DEFAULT_PARTS = ["part_0", "part_1", "part_2", "part_3"] as const;

const monthSchema = z.strictObject({
  name: z.string().trim().min(1).describe("Month name"),
  days: z.int().min(1).describe("Number of days in this month"),
});

const clockSchema = z
  .strictObject({
    parts: z.array(z.string().trim().min(1)).min(1).optional().describe("Parts of the day in order; defaults to four parts"),
    start: z.int().min(0).default(0).describe("Zero-based starting position in parts"),
    day: z.int().min(1).default(1).describe("Starting day"),
    year: z.int().min(1).default(1).describe("Starting year, used when months are given"),
    month: z.int().min(1).default(1).describe("One-based starting month, used when months are given"),
    weekday: z.int().min(0).default(0).describe("Zero-based starting position in weekdays"),
    era: z.string().trim().min(1).optional().describe("Optional calendar era name"),
    months: z.array(monthSchema).min(1).optional().describe("Months in order, each with a name and day count"),
    weekdays: z.array(z.string().trim().min(1)).min(1).optional().describe("Weekday names in order"),
    turnsPerPart: z.int().min(1).max(20).default(1).describe("Player turns before the clock automatically advances one part"),
    rule: z.string().trim().min(1).optional().describe("Timetable or pacing note for the narrator and bookkeeper"),
  })
  .refine(({ parts }) => !parts || new Set(parts.map((p) => p.toLowerCase())).size === parts.length, "parts must have distinct names")
  .refine(({ parts, start }) => start < (parts?.length ?? DEFAULT_PARTS.length), "start must be a position in parts")
  .refine(({ months, month }) => !months || month <= months.length, "month must lie within months")
  .refine(({ months, month, day }) => !months || day <= (months[month - 1]?.days ?? Infinity), "day must lie within the starting month")
  .refine(({ weekdays, weekday }) => !weekdays || weekday < weekdays.length, "weekday must be a position in weekdays");

const settings = z.strictObject({ clock: clockSchema.default({ start: 0, day: 1, year: 1, month: 1, weekday: 0, turnsPerPart: 1 }) });
const uses = { listeners: every(changes) };
const state = {
  /** Parts of the day elapsed since the game began. */
  elapsed: z.int().min(0).default(0),
  /** Whether time@1/skip already moved the clock during this turn. */
  moved: z.boolean().default(false),
  /** Player turns elapsed within the current part when turnsPerPart > 1. */
  ticks: z.int().min(0).default(0),
  /** Transactional change ids queued for listeners; rolls back automatically if a child call throws. */
  pending: z.array(z.int()).default([]),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

const dispatchChanges = createChangeDispatcher("official.time");

const partsOf = (ctx: C) => ctx.settings.clock.parts ?? DEFAULT_PARTS.map((key) => ctx.t(key));

function calendarDate(months: { name: string; days: number }[], year: number, month: number, day: number, daysPassed: number) {
  const yearDays = months.reduce((sum, m) => sum + m.days, 0);
  year += Math.floor(daysPassed / yearDays);
  let left = daysPassed % yearDays;
  let index = month - 1;
  while (left > 0) {
    const rest = months[index]!.days - day;
    if (left <= rest) return { year, month: months[index]!.name, day: day + left };
    left -= rest + 1;
    day = 1;
    if (++index >= months.length) {
      index = 0;
      year++;
    }
  }
  return { year, month: months[index]!.name, day };
}

function at(ctx: C, elapsed: number) {
  const { clock } = ctx.settings;
  const parts = partsOf(ctx);
  const total = clock.start + elapsed;
  const days = Math.floor(total / parts.length);
  const partIndex = total % parts.length;
  const cal = clock.months ? calendarDate(clock.months, clock.year, clock.month, clock.day, days) : undefined;
  const weekday = clock.weekdays ? clock.weekdays[(clock.weekday + days) % clock.weekdays.length]! : undefined;
  return { elapsed, days, day: cal?.day ?? clock.day + days, year: cal?.year, month: cal?.month, weekday, partIndex, part: parts[partIndex]! };
}

function snapshot(ctx: C, elapsed: number): Record<string, number | string> {
  const { day, part, days, year, month, weekday } = at(ctx, elapsed);
  return { day, part, days, elapsed, ...(weekday !== undefined && { weekday }), ...(month !== undefined && { month }), ...(year !== undefined && { year }) };
}

function dateText(ctx: C, snap: ReturnType<typeof at>): { key: string; values: Record<string, string | number> } {
  const { era } = ctx.settings.clock;
  if (snap.month !== undefined && snap.year !== undefined) {
    return era
      ? { key: "calendar_era", values: { era, year: snap.year, month: snap.month, day: snap.day } }
      : { key: snap.year >= 100 ? "calendar_ce" : "calendar", values: { year: snap.year, month: snap.month, day: snap.day } };
  }
  return { key: "day_num", values: { day: snap.day } };
}

function describeTime(ctx: C, elapsed: number): string {
  const snap = at(ctx, elapsed);
  const date = dateText(ctx, snap);
  const formatted = ctx.t(date.key, date.values);
  return snap.weekday !== undefined
    ? ctx.t("date_weekday_part", { date: formatted, weekday: snap.weekday, part: snap.part })
    : ctx.t("date_part", { date: formatted, part: snap.part });
}

/** Moves the clock forward by `delta` parts and notifies every changes@1 listener. */
async function move(ctx: C, delta: number): Promise<void> {
  if (delta <= 0) return;
  const before = await ctx.state.get("elapsed");
  const now = before + delta;
  const prev = snapshot(ctx, before);
  const next = snapshot(ctx, now);
  await ctx.state.set("elapsed", now);
  const events: ChangeNotice[] = [];
  for (const [id, value] of Object.entries(next))
    if (prev[id] !== value) events.push({ id, before: prev[id]!, now: value });
  await dispatchChanges(ctx, events);
}

/** Keeps the story's date and time of day, counting player passages automatically. */
export default definePlugin({ id: "official.time", uses, state, settings })
  .provide(values, {
    values: async (_, ctx) => snapshot(ctx, await ctx.state.get("elapsed")),
  })
  .provide(time, {
    async skip({ to, days: requested, parts: count }, ctx) {
      if (count && (requested !== undefined || to)) throw fail("invalid_input", "Give parts alone or a destination");
      const days = requested ?? 0;
      if (!count && !days && !to) throw fail("invalid_input", "Give days or a part of the day to skip to");
      const parts = partsOf(ctx);
      const elapsed = await ctx.state.get("elapsed");
      const { partIndex } = at(ctx, elapsed);
      let delta = count ?? days * parts.length;
      if (to !== undefined) {
        const target = parts.findIndex((p) => p === to || p.toLowerCase() === to.toLowerCase());
        if (target < 0) throw fail("invalid_input", `Unknown part "${to}"; expected one of: ${parts.join(", ")}`);
        delta = days > 0 ? days * parts.length + (target - partIndex) : target > partIndex ? target - partIndex : parts.length - partIndex + target;
      }
      await ctx.state.set("moved", true);
      await ctx.state.set("ticks", 0);
      const next = at(ctx, elapsed + delta);
      const notice: Text = next.month !== undefined
        ? { key: "skipped_date", values: { month: next.month, day: next.day, part: next.part } }
        : { key: "skipped_day", values: { day: next.day, part: next.part } };
      await ctx.show({ type: "text", text: notice });
      await move(ctx, delta);
      return null;
    },
    async now(_, ctx) {
      const elapsed = await ctx.state.get("elapsed"), snap = at(ctx, elapsed), { era, rule } = ctx.settings.clock;
      return {
        day: snap.day, part: snap.part, days: snap.days, elapsed,
        ...(snap.year !== undefined && { year: snap.year }), ...(snap.month !== undefined && { month: snap.month }),
        ...(snap.weekday !== undefined && { weekday: snap.weekday }), ...(era && { era }),
        formatted: describeTime(ctx, elapsed), parts: partsOf(ctx), ...(rule && { rule }),
      };
    },
  })
  .provide(facts, {
    async tell({ news }, ctx) {
      if (await ctx.state.get("moved")) await ctx.state.set("moved", false);
      const { rule, turnsPerPart } = ctx.settings.clock;
      const time = describeTime(ctx, await ctx.state.get("elapsed"));
      const reading = turnsPerPart > 1 && countsTurn(news)
        ? ctx.t("paced_fact", { time, remaining: Math.max(1, turnsPerPart - await ctx.state.get("ticks")) })
        : ctx.t("fact", { time });
      return { ...(rule && { "time/rule": rule }), time: reading };
    },
    async check(_, ctx) {
      const { rule, turnsPerPart } = ctx.settings.clock;
      const base = turnsPerPart > 1
        ? ctx.t("rules_paced", { parts: partsOf(ctx).join(" > "), count: turnsPerPart })
        : ctx.t("rules", { parts: partsOf(ctx).join(" > ") });
      return {
        rules: rule ? `${base}\n${rule}` : base,
        current: ctx.t("fact", { time: describeTime(ctx, await ctx.state.get("elapsed")) }),
      };
    },
  })
  .provide(after, {
    async after({ news }, ctx) {
      if (await ctx.state.get("moved")) {
        await ctx.state.set("moved", false);
        return null;
      }
      if (countsTurn(news)) {
        const pace = ctx.settings.clock.turnsPerPart;
        const ticks = (await ctx.state.get("ticks")) + 1;
        if (ticks >= pace) {
          await ctx.state.set("ticks", 0);
          await move(ctx, 1);
          if (pace > 1) {
            const next = at(ctx, await ctx.state.get("elapsed"));
            await ctx.show({
              type: "text",
              text: next.month !== undefined
                ? { key: "skipped_date", values: { month: next.month, day: next.day, part: next.part } }
                : { key: "skipped_day", values: { day: next.day, part: next.part } },
            });
          }
        } else {
          await ctx.state.set("ticks", ticks);
        }
      }
      return null;
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const snap = at(ctx, await ctx.state.get("elapsed"));
      const partText = ctx.settings.clock.parts ? snap.part : ctx.t(DEFAULT_PARTS[snap.partIndex]!);
      return [{
        place: "status" as const,
        block: {
          type: "card" as const,
          title: { key: "title" },
          rows: [{ name: dateText(ctx, snap), value: snap.weekday !== undefined ? { key: "date_part", values: { date: snap.weekday, part: partText } } : partText }],
        },
      }];
    },
  });
