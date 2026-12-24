import { z } from "zod";
import { definePlugin, fail, view, type Ctx } from "#kernel";
import { facts } from "#contracts/facts";
import { health } from "#contracts/health";
import { sheet } from "#contracts/sheet";

const common = { id: z.string(), name: z.string(), rule: z.string(), hidden: z.boolean().default(false) };
const valueSchema = z.union([
  z.strictObject({ ...common, start: z.int(), min: z.int(), max: z.int(), health: z.boolean().default(false) }),
  z.strictObject({ ...common, start: z.int(), stages: z.array(z.string()).min(1), forward: z.boolean().default(false) }),
]);
type Value = z.infer<typeof valueSchema>;
const settings = z.object({ values: z.array(valueSchema) });

const state = {
  /** By id; a stage is stored as its position. Only what has changed since the start. */
  now: z.record(z.string(), z.int()).default({}),
  /** The values the narrator knows. */
  told: z.record(z.string(), z.int()).default({}),
};
type C = Ctx<{}, typeof state>;

const all = (ctx: C) => settings.parse(ctx.settings).values;
const words = (value: Value, now: number) => ("stages" in value ? value.stages[now]! : `${now}/${value.max}`);

async function find(ctx: C, id: string): Promise<{ value: Value; now: number }> {
  const value = all(ctx).find((value) => value.id === id);
  if (!value) throw fail("not_found", `No value ${id}`);
  return { value, now: (await ctx.state.get("now"))[id] ?? value.start };
}

async function put(ctx: C, value: Value, before: number, now: number): Promise<null> {
  if (now === before) return null;
  await ctx.state.set("now", { ...(await ctx.state.get("now")), [value.id]: now });
  if (value.hidden) return null;
  const { name } = value;
  await ctx.show({
    type: "text",
    text: "stages" in value ? { key: "moved", values: { name, to: words(value, now) } } : { key: "changed", values: { name, by: now - before } },
  });
  return null;
}

/** Numbers and stages that the world defines: health, trust, the tide. The world also says what changes them. */
export const sheetPlugin = definePlugin({ id: "official.sheet", state })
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
      if ("stages" in value && value.forward && next < now) throw fail("not_allowed", `${id} never goes back`);
      return put(ctx, value, now, next);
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
      if (!value) throw fail("not_found", "This world does not count health");
      await ctx.state.set("now", { ...(await ctx.state.get("now")), [value.id]: now });
      return null;
    },
  })
  .provide(facts, {
    async tell(_, ctx) {
      const now = await ctx.state.get("now");
      const told = await ctx.state.get("told");
      const current = Object.fromEntries(all(ctx).map((value) => [value.id, now[value.id] ?? value.start]));
      await ctx.state.set("told", current);
      return all(ctx)
        .filter(({ id }) => told[id] !== current[id])
        .map((value) => `${value.name}: ${words(value, current[value.id]!)}`)
        .join("\n");
    },
    async check(_, ctx) {
      const now = await ctx.state.get("now");
      const line = (value: Value) => {
        const stages = "stages" in value ? ` (${value.stages.join(" > ")})` : "";
        return `- ${value.id}: ${value.name}, ${ctx.t("now")} ${words(value, now[value.id] ?? value.start)}${stages}. ${value.rule}`;
      };
      return [ctx.t("list"), ...all(ctx).map(line)].join("\n");
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const now = await ctx.state.get("now");
      const rows = all(ctx)
        .filter((value) => !value.hidden)
        .map((value) => {
          const at = now[value.id] ?? value.start;
          return {
            name: value.name,
            value: words(value, at),
            share: "stages" in value ? undefined : (at - value.min) / (value.max - value.min),
          };
        });
      return rows.length === 0 ? [] : [{ place: "panel" as const, block: { type: "card" as const, title: { key: "title" }, rows } }];
    },
  });
