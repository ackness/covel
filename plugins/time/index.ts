import { z } from "zod";
import { definePlugin, every, fail, view, type Ctx, type Text } from "#kernel";
import { after } from "#contracts/after";
import { changes } from "#contracts/changes";
import { facts } from "#contracts/facts";
import { time } from "#contracts/time";
import { values } from "#contracts/values";

const DEFAULT_PARTS = ["part_0", "part_1", "part_2", "part_3"] as const;

const clockSchema = z
  .strictObject({
    parts: z.array(z.string().trim().min(1)).min(1).optional().describe("Parts of the day in order; defaults to four parts"),
    start: z.int().min(0).default(0).describe("Zero-based starting position in parts"),
    day: z.int().min(1).default(1).describe("Starting day"),
    rule: z.string().trim().min(1).optional().describe("Timetable or pacing note for the bookkeeper"),
  })
  .refine(({ parts }) => !parts || new Set(parts.map((p) => p.toLowerCase())).size === parts.length, "parts must have distinct names")
  .refine(({ parts, start }) => start < (parts?.length ?? DEFAULT_PARTS.length), "start must be a position in parts");

const settings = z.strictObject({
  clock: clockSchema.default({ start: 0, day: 1 }),
});

const uses = { listeners: every(changes) };
const state = {
  /** Parts of the day elapsed since the game began. */
  elapsed: z.int().min(0).default(0),
  /** Whether time@1/skip already moved the clock during this turn. */
  moved: z.boolean().default(false),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

function partsOf(ctx: C): string[] {
  return ctx.settings.clock.parts ?? DEFAULT_PARTS.map((key) => ctx.t(key));
}

function at(ctx: C, elapsed: number) {
  const { clock } = ctx.settings;
  const parts = partsOf(ctx);
  const total = clock.start + elapsed;
  const days = Math.floor(total / parts.length);
  const partIndex = total % parts.length;
  return { elapsed, days, day: clock.day + days, partIndex, part: parts[partIndex]! };
}

function snapshot(ctx: C, elapsed: number): Record<string, number | string> {
  const { day, part, days } = at(ctx, elapsed);
  return { day, part, days, elapsed };
}

function describeTime(ctx: C, elapsed: number): string {
  const { day, part } = at(ctx, elapsed);
  return ctx.t("day_part", { day, part });
}

/** Moves the clock forward by `delta` parts and notifies every changes@1 listener. */
async function move(ctx: C, delta: number): Promise<void> {
  if (delta <= 0) return;
  const before = await ctx.state.get("elapsed");
  const now = before + delta;
  const prev = snapshot(ctx, before);
  const next = snapshot(ctx, now);
  await ctx.state.set("elapsed", now);
  for (const [id, value] of Object.entries(next)) {
    if (prev[id] !== value)
      for (const listener of ctx.use.listeners) await listener.changed({ id, before: prev[id]!, now: value });
  }
}

/** Keeps the story's date and time of day, counting player passages automatically. */
export default definePlugin({ id: "official.time", uses, state, settings })
  .provide(values, {
    values: async (_, ctx) => snapshot(ctx, await ctx.state.get("elapsed")),
  })
  .provide(time, {
    async skip({ to, days }, ctx) {
      if (days === 0 && to === undefined) throw fail("invalid_input", "Give days or a part of the day to skip to");
      const parts = partsOf(ctx);
      const elapsed = await ctx.state.get("elapsed");
      const { partIndex } = at(ctx, elapsed);
      let delta = days * parts.length;
      if (to !== undefined) {
        const target = parts.findIndex((p) => p === to || p.toLowerCase() === to.toLowerCase());
        if (target < 0) throw fail("invalid_input", `Unknown part "${to}"; expected one of: ${parts.join(", ")}`);
        delta = days > 0 ? days * parts.length + (target - partIndex) : target > partIndex ? target - partIndex : parts.length - partIndex + target;
      }
      await ctx.state.set("moved", true);
      const next = at(ctx, elapsed + delta);
      await ctx.show({ type: "text", text: { key: "skipped_day", values: { day: next.day, part: next.part } } });
      await move(ctx, delta);
      return null;
    },
  })
  .provide(facts, {
    async tell(_, ctx) {
      if (await ctx.state.get("moved")) await ctx.state.set("moved", false);
      return { time: ctx.t("fact", { time: describeTime(ctx, await ctx.state.get("elapsed")) }) };
    },
    async check(_, ctx) {
      const { rule } = ctx.settings.clock;
      const base = ctx.t("rules", { parts: partsOf(ctx).join(" > ") });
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
      if (news.startsWith("[player]")) await move(ctx, 1);
      return null;
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const { day, partIndex, part } = at(ctx, await ctx.state.get("elapsed"));
      const partValue: Text = ctx.settings.clock.parts ? part : { key: DEFAULT_PARTS[partIndex]! };
      return [
        {
          place: "panel" as const,
          block: {
            type: "card" as const,
            title: { key: "title" },
            rows: [
              { name: { key: "date" }, value: { key: "day_num", values: { day } } },
              { name: { key: "part" }, value: partValue },
            ],
          },
        },
      ];
    },
  });
