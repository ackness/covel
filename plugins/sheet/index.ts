import { z } from "zod";
import { definePlugin, every, fail, view, type Ctx, type Text } from "#kernel";
import { changes } from "#contracts/changes";
import { facts } from "#contracts/facts";
import { health } from "#contracts/health";
import { modifiers } from "#contracts/modifiers";
import { sheet } from "#contracts/sheet";
import { values } from "#contracts/values";

const DEFAULT_LEVELS = [
  { maxShare: 0.2, key: "level_0" },
  { maxShare: 0.4, key: "level_1" },
  { maxShare: 0.5999999, key: "level_2" },
  { maxShare: 0.7999999, key: "level_3" },
  { maxShare: 0.9249999, key: "level_4" },
  { maxShare: 1, key: "level_5" },
] as const;

const common = {
  id: z.string().refine((id) => !(id in {}), "this word means something else in the program"),
  name: z.string(),
  rule: z.string().describe("When and how this value changes, for the bookkeeper"),
  hidden: z.boolean().default(false).describe("Keep out of the player's panel and notices"),
  forward: z.boolean().default(false).describe("Never allow this value to go backwards"),
  world: z.boolean().default(false).describe("Show in the world values panel with manual adjustments instead of the pinned status bar"),
  person: z.boolean().default(false).describe("Track as a person's affinity in the unified Affinity panel"),
};
const levelSchema = z.strictObject({
  min: z.int().describe("Lowest value that enters this level"),
  name: z.string().trim().min(1).describe("Level name shown to players and models"),
});
const valueSchema = z.union([
  z.strictObject({
    ...common,
    start: z.int(),
    min: z.int(),
    max: z.int(),
    health: z.boolean().default(false).describe("Used as health in fights; cannot be hidden or below 0"),
    levels: z.array(levelSchema).min(1).optional().describe("Ordered thresholds mapping numbers to named levels"),
  })
    .refine(({ start, min, max }) => min < max && min <= start && start <= max, "start must lie between min and max")
    .refine(({ health, hidden, min }) => !health || (!hidden && min >= 0), "fights show the health, so it cannot be hidden or below 0")
    .refine(({ person, health }) => !(person && health), "affinity cannot be combat health")
    .refine(({ person, world }) => !(person && world), "affinity cannot also be a world value")
    .refine(
      ({ levels, min, max }) =>
        !levels ||
        levels.length === 0 ||
        (levels[0]!.min <= min &&
          levels.at(-1)!.min <= max &&
          levels.every((level, i) => i === 0 || level.min > levels[i - 1]!.min) &&
          new Set(levels.map((level) => level.name)).size === levels.length),
      "levels must start at or below min, increase strictly within max, and have distinct names",
    ),
  z.strictObject({ ...common, start: z.int().describe("Position of the starting stage"), stages: z.array(z.string()).min(1).describe("Stage names in order") })
    .refine(({ start, stages }) => start in stages, "start must be the position of a stage")
    .refine(({ person, world }) => !(person && world), "affinity cannot also be a world value"),
]);
const ruleSchema = z.strictObject({
  id: z.string().refine((id) => !(id in {}), "this word means something else in the program"),
  name: z.string().trim().min(1),
  text: z.string().trim().min(1).describe("Rule held for the whole world, shown to the player and sent to the narrator"),
  category: z.string().trim().min(1).optional().describe("Optional group label, such as law, taboo, or custom"),
});
type Value = z.infer<typeof valueSchema>;
const settings = z
  .strictObject({
    values: z.array(valueSchema).default([]).meta({ description: "Numbers and staged values tracked for this world", grows: true }),
    rules: z.array(ruleSchema).default([]).meta({ description: "Rules, laws and customs that hold for the whole world", grows: true }),
  })
  .refine(({ values }) => {
    const ids = new Set(values.map((v) => v.id));
    return values.every((v) => "stages" in v || (!v.person && !v.levels) || !ids.has(`${v.id}.level`));
  }, "value id collides with a generated .level value");

const uses = { listeners: every(changes) };
const state = {
  /** By id; a stage is stored as its position. Only what has changed since the start. */
  now: z.record(z.string(), z.int()).default({}),
  /** Transactional change ids queued for listeners; rolls back automatically if a child call throws. */
  pending: z.array(z.int()).default([]),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

const MAX_DISPATCHES = 30;
const all = (ctx: C) => ctx.settings.values;
const bare = (value: Value, now: number) => ("stages" in value ? value.stages[now]! : now);
const chunk = <T>(xs: T[], n = 100): T[][] => (xs.length <= n ? [xs] : Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n)));
type ChangeNotice = { id: string; before: number | string; now: number | string };
// Payloads live per step AbortSignal while queued ids live in draft state so rolled-back child calls never fire listeners.
const pendingChanges = new WeakMap<AbortSignal, { nextId: number; byId: Map<number, ChangeNotice>; draining: boolean; dispatches: number }>();

function levelOf(ctx: C, value: Value, now: number): { name: string; token: string } | undefined {
  if ("stages" in value) return undefined;
  if (value.levels) {
    let found = value.levels[0]!;
    for (const level of value.levels) if (now >= level.min) found = level;
    return { name: found.name, token: found.name };
  }
  if (!value.person) return undefined;
  const share = (now - value.min) / (value.max - value.min);
  const tier = DEFAULT_LEVELS.find((entry) => share <= entry.maxShare) ?? DEFAULT_LEVELS.at(-1)!;
  return { name: ctx.t(tier.key), token: tier.key };
}

const words = (ctx: C, value: Value, now: number) => {
  if ("stages" in value) return value.stages[now]!;
  const range = value.min < 0 ? `${now} (${value.min}..${value.max})` : `${now}/${value.max}`;
  const level = levelOf(ctx, value, now);
  return level ? `${level.name} (${value.min < 0 ? `${now}, ${value.min}..${value.max}` : range})` : range;
};

async function find(ctx: C, id: string): Promise<{ value: Value; now: number }> {
  const value = all(ctx).find((value) => value.id === id);
  if (!value) throw fail("not_found", `No value ${id}`);
  return { value, now: (await ctx.state.get("now"))[id] ?? value.start };
}

/** Every change goes through here, so listeners see committed writes in order and loops abort cleanly. */
async function store(ctx: C, value: Value, before: number, now: number): Promise<null> {
  if (now === before) return null;
  await ctx.state.set("now", { ...(await ctx.state.get("now")), [value.id]: now });
  if (ctx.use.listeners.length === 0) return null;
  const prevLevel = levelOf(ctx, value, before);
  const nextLevel = levelOf(ctx, value, now);
  let bus = pendingChanges.get(ctx.signal);
  if (!bus) pendingChanges.set(ctx.signal, (bus = { nextId: 0, byId: new Map(), draining: false, dispatches: 0 }));
  const added: number[] = [];
  const enqueue = (ev: ChangeNotice) => {
    const id = ++bus!.nextId;
    bus!.byId.set(id, ev);
    added.push(id);
  };
  enqueue({ id: value.id, before: bare(value, before), now: bare(value, now) });
  if (prevLevel && nextLevel && prevLevel.name !== nextLevel.name)
    enqueue({ id: `${value.id}.level`, before: prevLevel.name, now: nextLevel.name });
  await ctx.state.set("pending", [...(await ctx.state.get("pending")), ...added]);
  if (bus.draining) return null;
  bus.draining = true;
  try {
    for (;;) {
      const ids = await ctx.state.get("pending");
      if (ids.length === 0) break;
      const [head, ...rest] = ids;
      await ctx.state.set("pending", rest);
      const event = bus.byId.get(head!);
      if (!event) continue;
      bus.byId.delete(head!);
      if (++bus.dispatches > MAX_DISPATCHES) throw fail("internal", "Calls go in a circle: official.sheet changes");
      for (const listener of ctx.use.listeners) await listener.changed(event);
    }
  } finally {
    pendingChanges.delete(ctx.signal);
  }
  return null;
}

function changeNotice(ctx: C, value: Value, before: number, now: number): Text {
  const { name } = value;
  if ("stages" in value) {
    return value.person
      ? { key: "affinity_moved", values: { name, before: value.stages[before]!, after: value.stages[now]! } }
      : { key: "moved", values: { name, to: words(ctx, value, now) } };
  }
  const prevLevel = levelOf(ctx, value, before);
  const nextLevel = levelOf(ctx, value, now);
  if (value.person && prevLevel && nextLevel) {
    return prevLevel.name !== nextLevel.name
      ? { key: "affinity_level", values: { name, by: now - before, before: prevLevel.name, after: nextLevel.name } }
      : { key: "affinity_changed", values: { name, by: now - before, value: now, level: nextLevel.name } };
  }
  return { key: "changed", values: { name, by: now - before } };
}

async function put(ctx: C, value: Value, before: number, now: number): Promise<null> {
  if (value.forward && now < before) throw fail("not_allowed", `${value.id} never goes back`);
  if (now === before || value.hidden) return store(ctx, value, before, now);
  await ctx.show({ type: "text", text: changeNotice(ctx, value, before, now) });
  return store(ctx, value, before, now);
}

function affinityPenalty(ctx: C, value: Value, at: number): { reason: string; steps: number } | undefined {
  if (!value.person || value.hidden) return undefined;
  if ("stages" in value) {
    const steps = Math.min(3, value.start - at);
    return steps > 0 ? { reason: `${value.name} (${value.stages[at]!})`, steps } : undefined;
  }
  const level = levelOf(ctx, value, at);
  if (!level) return undefined;
  if (!value.levels) {
    const idx = DEFAULT_LEVELS.findIndex((entry) => entry.key === level.token);
    const steps = idx >= 0 && idx < 2 ? 2 - idx : 0;
    return steps > 0 ? { reason: `${value.name} (${level.name})`, steps } : undefined;
  }
  const baseline = value.min < 0 ? 0 : value.start;
  const neutral = value.levels.findLastIndex((entry) => baseline >= entry.min);
  const current = value.levels.findLastIndex((entry) => at >= entry.min);
  const steps = Math.min(3, neutral - current);
  return steps > 0 ? { reason: `${value.name} (${level.name})`, steps } : undefined;
}

const matchesPerson = (value: Value, person: string, what: string) => {
  const [name, p, w] = [value.name.toLowerCase(), person.trim().toLowerCase(), what.toLowerCase()];
  if (p) return value.id.toLowerCase() === p || name === p || name.includes(p) || p.includes(name);
  return Boolean(w) && w.includes(name);
};

/** Numbers and stages that the world defines: health, trust, the tide. The world also says what changes them. */
export default definePlugin({ id: "official.sheet", uses, state, settings })
  .provide(modifiers, {
    async forCheck({ person, what }, ctx) {
      if (!person && !what) return [];
      const now = await ctx.state.get("now");
      return all(ctx).flatMap((value) => {
        if (!value.person || value.hidden || !matchesPerson(value, person, what)) return [];
        const penalty = affinityPenalty(ctx, value, now[value.id] ?? value.start);
        return penalty ? [penalty] : [];
      });
    },
  })
  .provide(values, {
    async values(_, ctx) {
      const now = await ctx.state.get("now");
      const entries: [string, number | string][] = [];
      for (const value of all(ctx)) {
        const at = now[value.id] ?? value.start;
        entries.push([value.id, bare(value, at)]);
        const level = levelOf(ctx, value, at);
        if (level) entries.push([`${value.id}.level`, level.name]);
      }
      return Object.fromEntries(entries);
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
      const prevLevel = levelOf(ctx, value, now);
      const nextLevel = levelOf(ctx, value, next);
      const notice: Text =
        prevLevel && nextLevel && prevLevel.name !== nextLevel.name
          ? { key: "corrected_level", values: { name: value.name, to: words(ctx, value, next), before: prevLevel.name, after: nextLevel.name } }
          : { key: "corrected", values: { name: value.name, to: words(ctx, value, next) } };
      await ctx.show({ type: "text", text: notice });
      // Manual correction can reverse a forward-only value to fix a mistaken bookkeeper change.
      return store(ctx, value, now, next);
    },
    async hidden(_, ctx) {
      return all(ctx).flatMap((v) =>
        v.hidden ? [v.id, ...(!("stages" in v) && (v.person || v.levels) ? [`${v.id}.level`] : [])] : [],
      );
    },
    async writable(_, ctx) {
      return Object.fromEntries(
        all(ctx).map((v) => [
          v.id,
          "stages" in v
            ? { kind: "stage" as const, stages: v.stages, forward: v.forward }
            : { kind: "number" as const, min: v.min, max: v.max, forward: v.forward },
        ]),
      );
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
        ...all(ctx).map((value) => [`sheet/${value.id}`, `${value.name}: ${words(ctx, value, now[value.id] ?? value.start)}`]),
      ]);
    },
    async check(_, ctx) {
      const now = await ctx.state.get("now");
      const describeLevels = (value: Value) => {
        if ("stages" in value) return ` (${value.stages.join(" > ")})`;
        if (value.levels) return ` (${value.levels.map((l) => `${l.name} ${l.min}`).join(" | ")})`;
        if (value.person) return ` (${value.min}..${value.max}: ${DEFAULT_LEVELS.map((l) => ctx.t(l.key)).join(" > ")})`;
        return "";
      };
      const rule = (value: Value) => `- ${value.id}: ${value.name}${value.hidden ? ` (${ctx.t("hidden")})` : ""}${describeLevels(value)}. ${value.rule}`;
      const values = all(ctx);
      return {
        rules: values.length ? [ctx.t("list"), ...values.map(rule)].join("\n") : "",
        current: values.length ? [ctx.t("now"), ...values.map((value) => `- ${value.id}: ${words(ctx, value, now[value.id] ?? value.start)}`)].join("\n") : "",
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
          value: words(ctx, value, at),
          share: "stages" in value ? undefined : (at - value.min) / (value.max - value.min),
        };
      };
      const personRow = (value: Value) => {
        const at = now[value.id] ?? value.start;
        if ("stages" in value)
          return { name: value.name, value: value.stages[at]!, share: value.stages.length > 1 ? at / (value.stages.length - 1) : 1 };
        const level = levelOf(ctx, value, at)!;
        return {
          name: value.name,
          value: { key: "level_val", values: { level: level.token, value: at } },
          share: (at - value.min) / (value.max - value.min),
        };
      };
      const visible = all(ctx).filter((value) => !value.hidden);
      const statusRows = visible.filter((value) => !value.world && !value.person).map(row);
      const worldValues = visible.filter((value) => value.world && !value.person);
      const people = visible.filter((value) => value.person);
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
      const cards = <R extends { name: Text; value: Text; share?: number }>(place: "status" | "panel", key: string, rows: R[]) =>
        rows.length ? chunk(rows).map((part) => ({ place, block: { type: "card" as const, title: { key }, rows: part } })) : [];
      return [
        ...cards("status", "title", statusRows),
        ...cards("panel", "affinity", people.map(personRow)),
        ...cards("panel", "world_rules", ruleRows),
        ...cards("panel", "world_values", worldValues.map(row)),
        ...(options.length ? [{ place: "panel" as const, block: { type: "choices" as const, options } }] : []),
      ];
    },
  });
