import { z } from "zod";
import type { Client, Json } from "#kernel";
import type { model } from "#contracts/model";

export const conditionSchema = z.record(z.string(), z.union([z.array(z.string()).min(1), z.strictObject({ min: z.int().optional(), max: z.int().optional() })]));

export const rewardSchema = z.union([
  z.strictObject({ item: z.string().trim().min(1).max(60), about: z.string().max(120).default(""), count: z.int().min(1).max(9999).default(1) }),
  z.strictObject({ value: z.string().min(1), by: z.int() }),
  z.strictObject({ value: z.string().min(1), to: z.string().min(1) }),
]);
export type Reward = z.infer<typeof rewardSchema>;

export const choiceSchema = z.strictObject({
  id: z.string().min(1),
  label: z.string().trim().min(1).max(160).describe("Hidden action shown to the player once unlocked"),
  tell: z.string().min(1).optional().describe("What the narrator brings into the next passage once chosen"),
  if: conditionSchema.default({}).describe("Current value conditions required while this choice remains available"),
  needsItem: z.string().trim().min(1).optional().describe("Item id or name the player must currently carry to take this choice"),
  rewards: z.array(rewardSchema).default([]).describe("Items or value changes granted when chosen"),
});

export const deadlineSchema = z.strictObject({
  if: conditionSchema.describe("Condition on values@1 (such as day, days, or elapsed from official.time) that expires this goal"),
  label: z.string().trim().min(1).max(120).optional().describe("Short deadline shown to the player and narrator"),
  missed: z.string().trim().min(1).max(300).optional().describe("What the narrator brings in once this deadline is missed"),
}).refine((d) => Object.keys(d.if).length > 0, "a deadline needs an if condition");

export const pointSchema = z
  .strictObject({
    id: z.string(),
    when: z.string().min(1).optional().describe("What must have happened, judged by a model; without it, happens as soon as if and after allow"),
    if: conditionSchema.default({}).describe("Values the point waits for, by id: allowed stage names, or a number within min/max limits"),
    quest: z.string().optional().describe("Quest name shown to the player; must be paired with goal"),
    goal: z.string().optional().describe("Goal shown under its quest; omit with quest to keep the point secret"),
    giver: z.string().trim().min(1).max(80).optional().describe("Person or faction who gave this quest"),
    reward: z.string().trim().min(1).max(160).optional().describe("Promised reward shown on the quest card"),
    deadline: deadlineSchema.optional().describe("Condition on values@1 that expires this goal if still open"),
    stage: z.string().min(1).optional().describe("Main-line stage title shown to the player once reached"),
    hidden: z.boolean().default(false).describe("Keep invisible to the player until unlocked"),
    about: z.string().optional().describe("What the player knows about the quest or stage; one point is enough"),
    tell: z.string().optional().describe("What the narrator brings into the next passage once this has happened"),
    choices: z.array(choiceSchema).default([]).describe("Hidden choices unlocked for the player once this point is reached"),
    exclusiveChoices: z.boolean().default(true).describe("When true, picking one choice on this point closes its sibling choices"),
    rewards: z.array(rewardSchema).default([]).describe("Items or value changes granted when this point is reached"),
    after: z.array(z.string()).default([]).describe("Points that must have happened before"),
    cancels: z.array(z.string()).default([]).describe("Points that can no longer happen afterwards"),
  })
  .refine((point) => (point.quest === undefined) === (point.goal === undefined), "quest and goal belong together")
  .refine((point) => point.stage !== undefined || point.when !== undefined || Object.keys(point.if).length > 0, "a point needs when or if");
export type Point = z.infer<typeof pointSchema>;

export const plannerSchema = z.strictObject({
  enabled: z.boolean().default(false).describe("Periodically ask a model to plan hidden events during play"),
  every: z.int().min(1).max(20).default(5).describe("How many player turns between planning calls"),
  maxPlanned: z.int().min(1).max(20).default(6).describe("Maximum hidden events planned during a game"),
}).default({ enabled: false, every: 5, maxPlanned: 6 });

const planOutputSchema = z.object({
  points: z.array(z.object({
    if: conditionSchema, when: z.string().min(1).optional(), tell: z.string().min(1).optional(),
    choices: z.array(choiceSchema.omit({ id: true })).max(3).default([]), rewards: z.array(rewardSchema).max(4).default([]),
  })).max(2),
});

function parseJson(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  if (!trimmed.startsWith("{")) return undefined;
  try { return JSON.parse(trimmed); } catch { return undefined; }
}

const validCondition = (ifMap: Point["if"], vals: Map<string, number | string>) => {
  const entries = Object.entries(ifMap);
  return entries.length > 0 && entries.every(([key, want]) => {
    const now = vals.get(key);
    if (now === undefined) return false;
    return Array.isArray(want) ? typeof now === "string" && want.length > 0
      : typeof now === "number" && (want.min !== undefined || want.max !== undefined) && (want.min === undefined || want.max === undefined || want.min <= want.max);
  });
};

export type WritableTarget = { kind: "number"; min: number; max: number; forward: boolean } | { kind: "stage"; stages: string[]; forward: boolean };

const filterRewards = (rewards: Reward[], writable: Map<string, WritableTarget>, vals: Map<string, number | string>, hasItems: boolean) =>
  rewards.filter((r) => {
    if ("item" in r) return hasItems;
    const t = writable.get(r.value);
    if (!t) return false;
    if ("by" in r) return t.kind === "number" && r.by !== 0 && (!t.forward || r.by > 0);
    if (t.kind !== "stage" || !t.stages.includes(r.to)) return false;
    const now = vals.get(r.value);
    return !t.forward || typeof now !== "string" || t.stages.indexOf(r.to) > t.stages.indexOf(now);
  });

type PlanCtx = { language: string; t: (key: string, values?: Record<string, string | number>) => string; id: (word: string, taken?: (id: string) => boolean) => string };

/** Asks the model for 0-2 new hidden `if`-gated events and validates them strictly against live values. */
export async function planPoints(
  llm: Client<typeof model.methods>, ctx: PlanCtx, passage: { before: string; news: string; story: string },
  currentValues: Map<string, number | string>, writable: Map<string, WritableTarget>, hasItems: boolean, existing: Point[], room: number,
): Promise<Point[]> {
  if (currentValues.size === 0 || room <= 0) return [];
  const language = new Intl.DisplayNames("en", { type: "language" }).of(ctx.language) ?? ctx.language;
  const known = existing.slice(-20).map((p) => ({ id: p.id, ...(p.quest ? { quest: p.quest, goal: p.goal } : {}), ...(p.stage ? { stage: p.stage } : {}), ...(p.tell ? { tell: p.tell.slice(0, 120) } : {}) }));
  const messages = [
    { role: "system" as const, text: ctx.t("planner_rules", { language }) },
    { role: "user" as const, text: JSON.stringify({ values: Object.fromEntries(currentValues), writable: Object.fromEntries(writable), existing: known, before: passage.before.slice(0, 600), news: passage.news, story: passage.story.slice(0, 1200) }) },
  ];
  const answer = await llm.text({ purpose: "plan", messages, tools: [{ name: "plan", description: ctx.t("planner_tool"), input: z.toJSONSchema(planOutputSchema, { io: "input" }) as Json }] }).catch(() => undefined);
  const call = answer?.toolCalls.find((item) => item.name === "plan");
  const parsed = answer ? planOutputSchema.safeParse(call ? (typeof call.input === "string" ? parseJson(call.input) : call.input) : parseJson(answer.text)) : undefined;
  if (!parsed?.success) return [];

  const takenIds = new Set(existing.map((p) => p.id)), takenChoices = new Set(existing.flatMap((p) => p.choices.map((c) => c.id)));
  const accepted: Point[] = [];
  for (const item of parsed.data.points) {
    if (accepted.length >= room) break;
    if (!validCondition(item.if, currentValues)) continue;
    const rewards = filterRewards(item.rewards, writable, currentValues, hasItems);
    const choices = item.choices.flatMap((choice) => {
      const kept = filterRewards(choice.rewards, writable, currentValues, hasItems);
      if (choice.rewards.length > 0 && kept.length === 0 && !choice.tell) return [];
      const id = ctx.id("choice", (c) => takenChoices.has(c));
      takenChoices.add(id);
      return [{ ...choice, id, rewards: kept }];
    });
    if (!item.tell && choices.length === 0 && rewards.length === 0) continue;
    const id = ctx.id("event", (c) => takenIds.has(c));
    takenIds.add(id);
    const checked = pointSchema.safeParse({ id, hidden: true, if: item.if, ...(item.when ? { when: item.when } : {}), ...(item.tell ? { tell: item.tell } : {}), choices, rewards });
    if (checked.success) accepted.push(checked.data);
  }
  return accepted;
}
