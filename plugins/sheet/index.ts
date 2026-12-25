import { z } from "zod";
import { definePlugin, every, fail, view, type Ctx } from "#kernel";
import { changes } from "#contracts/changes";
import { facts } from "#contracts/facts";
import { health } from "#contracts/health";
import { sheet } from "#contracts/sheet";
import { values } from "#contracts/values";

const common = {
  id: z.string().refine((id) => !(id in {}), "this word means something else in the program"),
  name: z.string(),
  rule: z.string().describe("When and how this value changes, for the bookkeeper"),
  hidden: z.boolean().default(false).describe("Keep out of the player's panel and notices"),
  forward: z.boolean().default(false).describe("Never allow this value to go backwards"),
  world: z.boolean().default(false).describe("Show in the world values panel with manual adjustments instead of the pinned status bar"),
};
const valueSchema = z.union([
  z.strictObject({ ...common, start: z.int(), min: z.int(), max: z.int(), health: z.boolean().default(false).describe("Used as health in fights; cannot be hidden or below 0") })
    .refine(({ start, min, max }) => min < max && min <= start && start <= max, "start must lie between min and max")
    .refine(({ health, hidden, min }) => !health || (!hidden && min >= 0), "fights show the health, so it cannot be hidden or below 0"),
  z.strictObject({ ...common, start: z.int().describe("Position of the starting stage"), stages: z.array(z.string()).min(1).describe("Stage names in order") })
    .refine(({ start, stages }) => start in stages, "start must be the position of a stage"),
]);
const ruleSchema = z.strictObject({
  id: z.string().refine((id) => !(id in {}), "this word means something else in the program"),
  name: z.string().trim().min(1),
  text: z.string().trim().min(1).describe("Rule held for the whole world, shown to the player and sent to the narrator"),
  category: z.string().trim().min(1).optional().describe("Optional group label, such as law, taboo, or custom"),
});
type Value = z.infer<typeof valueSchema>;
const settings = z.strictObject({
  values: z.array(valueSchema).default([]).meta({ description: "Numbers and staged values tracked for this world", grows: true }),
  rules: z.array(ruleSchema).default([]).meta({ description: "Rules, laws and customs that hold for the whole world", grows: true }),
});

const uses = { listeners: every(changes) };
const state = {
  /** By id; a stage is stored as its position. Only what has changed since the start. */
  now: z.record(z.string(), z.int()).default({}),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

const all = (ctx: C) => ctx.settings.values;
const bare = (value: Value, now: number) => ("stages" in value ? value.stages[now]! : now);
const words = (value: Value, now: number) => {
  if ("stages" in value) return value.stages[now]!;
  return value.min < 0 ? `${now} (${value.min}..${value.max})` : `${now}/${value.max}`;
};

async function find(ctx: C, id: string): Promise<{ value: Value; now: number }> {
  const value = all(ctx).find((value) => value.id === id);
  if (!value) throw fail("not_found", `No value ${id}`);
  return { value, now: (await ctx.state.get("now"))[id] ?? value.start };
}

/** Every change goes through here, so nobody who listens misses one. */
async function store(ctx: C, value: Value, before: number, now: number): Promise<null> {
  if (now === before) return null;
  await ctx.state.set("now", { ...(await ctx.state.get("now")), [value.id]: now });
  // One after the other, in the order of the game's plugins.
  for (const listener of ctx.use.listeners) await listener.changed({ id: value.id, before: bare(value, before), now: bare(value, now) });
  return null;
}

async function put(ctx: C, value: Value, before: number, now: number): Promise<null> {
  if (value.forward && now < before) throw fail("not_allowed", `${value.id} never goes back`);
  if (now === before || value.hidden) return store(ctx, value, before, now);
  const { name } = value;
  await ctx.show({
    type: "text",
    text: "stages" in value ? { key: "moved", values: { name, to: words(value, now) } } : { key: "changed", values: { name, by: now - before } },
  });
  return store(ctx, value, before, now);
}

/** Numbers and stages that the world defines: health, trust, the tide. The world also says what changes them. */
export default definePlugin({ id: "official.sheet", uses, state, settings })
  .provide(values, {
    async values(_, ctx) {
      const now = await ctx.state.get("now");
      return Object.fromEntries(all(ctx).map((value) => [value.id, bare(value, now[value.id] ?? value.start)]));
    },
  })
  .provide(sheet, {
    async change({ id, by }, ctx) {
      const { value, now } = await find(ctx, id);
      if ("stages" in value) throw fail("invalid_input", `${id} has stages; move it`);
      return put(ctx, value, now, Math.min(value.max, Math.max(value.min, now + by)));
    },
    async move({ id, to }, ctx) {
      const { value, now } = await find(ctx, id);
      const next = "stages" in value ? value.stages.indexOf(to) : -1;
      if (next < 0) throw fail("invalid_input", `${id} has no stage "${to}"`);
      return put(ctx, value, now, next);
    },
    async set({ id, value: target }, ctx) {
      const { value, now } = await find(ctx, id);
      if (value.hidden) throw fail("not_found", `No visible value ${id}`);
      let next: number;
      if ("stages" in value) {
        if (typeof target !== "string") throw fail("invalid_input", `${id} expects a stage name`);
        next = value.stages.indexOf(target);
        if (next < 0) throw fail("invalid_input", `${id} has no stage "${target}"`);
      } else {
        if (typeof target !== "number") throw fail("invalid_input", `${id} expects an integer`);
        if (target < value.min || target > value.max) throw fail("invalid_input", `${id} must be between ${value.min} and ${value.max}`);
        next = target;
      }
      if (next === now) return null;
      await ctx.show({ type: "text", text: { key: "corrected", values: { name: value.name, to: words(value, next) } } });
      // Manual correction can reverse a forward-only value to fix a mistaken bookkeeper change.
      return store(ctx, value, now, next);
    },
  })
  .provide(health, {
    async get(_, ctx) {
      const value = all(ctx).find((value) => "health" in value && value.health);
      if (!value || "stages" in value) return null;
      return { now: (await find(ctx, value.id)).now, max: value.max };
    },
    async set({ now }, ctx) {
      const value = all(ctx).find((value) => "health" in value && value.health);
      if (!value || "stages" in value) throw fail("not_found", "This world does not count health");
      const { now: before } = await find(ctx, value.id);
      return store(ctx, value, before, Math.min(value.max, Math.max(value.min, now)));
    },
  })
  .provide(facts, {
    async tell(_, ctx) {
      const now = await ctx.state.get("now");
      return Object.fromEntries([
        ...ctx.settings.rules.map((rule) => [
          `sheet/rule/${rule.id}`,
          `${rule.category ? `[${rule.category}] ` : ""}${rule.name}: ${rule.text}`,
        ]),
        ...all(ctx).map((value) => [`sheet/${value.id}`, `${value.name}: ${words(value, now[value.id] ?? value.start)}`]),
      ]);
    },
    async check(_, ctx) {
      const now = await ctx.state.get("now");
      const rule = (value: Value) => {
        const stages = "stages" in value ? ` (${value.stages.join(" > ")})` : "";
        return `- ${value.id}: ${value.name}${value.hidden ? ` (${ctx.t("hidden")})` : ""}${stages}. ${value.rule}`;
      };
      const values = all(ctx);
      return {
        rules: values.length ? [ctx.t("list"), ...values.map(rule)].join("\n") : "",
        current: values.length ? [ctx.t("now"), ...values.map((value) => `- ${value.id}: ${words(value, now[value.id] ?? value.start)}`)].join("\n") : "",
      };
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const now = await ctx.state.get("now");
      const row = (value: Value) => {
        const at = now[value.id] ?? value.start;
        return {
          name: value.name,
          value: words(value, at),
          share: "stages" in value ? undefined : (at - value.min) / (value.max - value.min),
        };
      };
      const visible = all(ctx).filter((value) => !value.hidden);
      const statusRows = visible.filter((value) => !value.world).map(row);
      const worldValues = visible.filter((value) => value.world);
      const ruleRows = ctx.settings.rules.map((rule) => ({
        name: rule.category ? { key: "rule_titled", values: { category: rule.category, name: rule.name } } : rule.name,
        value: rule.text,
      }));
      const option = (key: string, value: Value, to: number | string) => ({
        label: { key, values: { name: value.name, to } },
        call: "sheet@1/set",
        input: { id: value.id, value: to },
      });
      const options = worldValues
        .flatMap((value) => {
          const at = now[value.id] ?? value.start;
          if ("stages" in value)
            return [at - 1, at + 1].filter((index) => index in value.stages).map((index) => option("adjust_stage", value, value.stages[index]!));
          return [...(at > value.min ? [option("adjust_down", value, at - 1)] : []), ...(at < value.max ? [option("adjust_up", value, at + 1)] : [])];
        })
        .slice(0, 100);
      return [
        ...(statusRows.length ? [{ place: "status" as const, block: { type: "card" as const, title: { key: "title" }, rows: statusRows } }] : []),
        ...(ruleRows.length ? [{ place: "panel" as const, block: { type: "card" as const, title: { key: "world_rules" }, rows: ruleRows } }] : []),
        ...(worldValues.length ? [{ place: "panel" as const, block: { type: "card" as const, title: { key: "world_values" }, rows: worldValues.map(row) } }] : []),
        ...(options.length ? [{ place: "panel" as const, block: { type: "choices" as const, options } }] : []),
      ];
    },
  });
