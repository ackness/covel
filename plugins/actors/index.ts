import { z } from "zod";
import { appendOnly, definePlugin, every, type Ctx, type Json } from "#kernel";
import { activity } from "#contracts/activity";
import { after } from "#contracts/after";
import { agent, clipText, isStartNews, MAX_CONTEXT, MAX_INPUT, type AgentToolSpec } from "#contracts/agent";
import { lore, type LoreProfile } from "#contracts/lore";
import { plot } from "#contracts/plot";
import { attitudeSchema, relations } from "#contracts/relations";
import { scene } from "#contracts/scene";
import { time } from "#contracts/time";
import { formatWatchLine, signals, watch, type WatchRecord } from "#contracts/watch";

const actorActionSchema = z.enum([
  "publish_watch",
  "resolve_watch",
  "set_relation",
  "begin_quest",
  "enter_scene",
  "leave_scene",
  "offer_item",
]);
type ActorAction = z.infer<typeof actorActionSchema>;

const offerItemEntrySchema = z.strictObject({
  item: z.string().trim().min(1).max(60),
  price: z.int().min(1).max(1_000_000).optional(),
  about: z.string().trim().max(160).optional(),
});

const actorSpecSchema = z.strictObject({
  id: z.string().trim().min(1).max(60),
  name: z.string().trim().min(1).max(80),
  role: z.string().trim().min(1).max(600).describe("Role instructions, personality, and operating boundaries"),
  goals: z.array(z.string().trim().min(1).max(200)).max(6).default([]),
  when: z.string().trim().min(1).max(200).optional().describe("Optional trigger cue for when this actor should wake"),
  actions: z.array(actorActionSchema).min(1).max(7).default(["publish_watch"]),
  presentOnly: z.boolean().default(true).describe("When true, wakes only while present in the current scene"),
  inventory: z.array(offerItemEntrySchema).max(32).default([]).describe("Authoritative goods this actor may offer; unlisted items are refused"),
});
type ActorSpec = z.infer<typeof actorSpecSchema>;

const settings = z
  .strictObject({
    enabled: z.boolean().default(true).meta({ player: true }),
    maxPerTurn: z.int().min(0).max(3).default(1).describe("Maximum autonomous actors awakened per turn").meta({ player: true }),
    actors: z.array(actorSpecSchema).default([]).meta({ description: "Role-pack characters or factions", grows: true }),
  })
  .refine(({ actors }) => new Set(actors.map((a) => a.id.toLowerCase())).size === actors.length, "actors must have distinct ids");

const triggerSchema = z.strictObject({
  kind: z.string(),
  watchId: z.string(),
  target: z.string(),
  state: z.string(),
  reason: z.string().optional(),
  sourceActor: z.string().optional(),
  consumedBy: z.array(z.string()).default([]),
});

const memorySchema = z.strictObject({
  actor: z.string(),
  step: z.int().min(0),
  summary: z.string(),
});

const uses = {
  agents: every(agent),
  watches: every(watch),
  scenes: every(scene),
  lores: every(lore),
  relations: every(relations),
  plots: every(plot),
  time: every(time),
  activities: every(activity),
};

const state = {
  pendingTriggers: z.array(triggerSchema).default([]),
  memory: appendOnly(memorySchema),
  cursor: z.int().min(0).default(0),
  lastPresent: z.array(z.string()).default([]),
  lastStory: z.string().default(""),
};

type C = Ctx<typeof uses, typeof state, typeof settings>;

// Tracks which actor is currently executing in this step so self-published watch signals never self-trigger on the next turn.
const actingActor = new WeakMap<AbortSignal, string>();

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const mentions = (haystack: string, needles: readonly string[]) => {
  const low = haystack.toLowerCase();
  return needles.some((n) => n.trim().length > 0 && low.includes(n.trim().toLowerCase()));
};

const publishWatchArgs = watch.methods.publish.input.omit({ managed: true });
const resolveWatchArgs = watch.methods.resolve.input;
const setRelationArgs = z.strictObject({
  to: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(60),
  attitude: attitudeSchema.default("neutral"),
  note: z.string().trim().max(200).optional(),
});
const beginQuestArgs = z.strictObject({
  quest: z.string().trim().min(1).max(60),
  about: z.string().trim().min(1).max(400),
  reward: z.string().trim().min(1).max(160).optional(),
  goals: z.array(z.string().trim().min(1).max(200)).min(1).max(3),
});
const enterSceneArgs = z.strictObject({
  expression: z.string().trim().max(40).optional(),
  mood: z.string().trim().max(60).optional(),
});
const leaveSceneArgs = z.strictObject({
  mood: z.string().trim().max(60).optional(),
});
const offerItemArgs = z.strictObject({
  item: z.string().trim().min(1).max(60),
  note: z.string().trim().max(180).optional(),
});

function buildTools(ctx: C, actor: ActorSpec): AgentToolSpec[] {
  const out: AgentToolSpec[] = [];
  const has = (name: ActorAction) => actor.actions.includes(name);
  if (has("publish_watch") && ctx.use.watches[0])
    out.push({ name: "publish_watch", description: "Publish or update a public temporary active constraint or obligation only; never secrets, standing rules/SOPs, or future plans.", input: z.toJSONSchema(publishWatchArgs, { io: "input" }) as Json });
  if (has("resolve_watch") && ctx.use.watches[0])
    out.push({ name: "resolve_watch", description: "Resolve an active public ongoing state from the visible list.", input: z.toJSONSchema(resolveWatchArgs, { io: "input" }) as Json });
  if (has("set_relation") && ctx.use.relations[0])
    out.push({ name: "set_relation", description: `Update ${actor.name}'s relationship toward another person or faction.`, input: z.toJSONSchema(setRelationArgs, { io: "input" }) as Json });
  if (has("begin_quest") && ctx.use.plots[0])
    out.push({ name: "begin_quest", description: `Register a new quest given by ${actor.name} ONLY after explicit player agreement; never for an unanswered offer.`, input: z.toJSONSchema(beginQuestArgs, { io: "input" }) as Json });
  if (has("enter_scene") && ctx.use.scenes[0])
    out.push({ name: "enter_scene", description: `Have ${actor.name} enter the current scene.`, input: z.toJSONSchema(enterSceneArgs, { io: "input" }) as Json });
  if (has("leave_scene") && ctx.use.scenes[0])
    out.push({ name: "leave_scene", description: `Have ${actor.name} leave the current scene.`, input: z.toJSONSchema(leaveSceneArgs, { io: "input" }) as Json });
  if (has("offer_item") && actor.inventory.length > 0)
    out.push({ name: "offer_item", description: "Recommend an item strictly from this actor's authoritative catalog (never executes a purchase without player confirmation).", input: z.toJSONSchema(offerItemArgs, { io: "input" }) as Json });
  return out;
}

async function executeAction(
  ctx: C,
  actor: ActorSpec,
  action: { name: string; input: Json },
  visibleWatches: readonly WatchRecord[],
): Promise<string | undefined> {
  if (!actor.actions.includes(action.name as ActorAction)) return undefined;
  try {
    if (action.name === "publish_watch" && ctx.use.watches[0]) {
      const args = publishWatchArgs.parse(action.input);
      if (args.id && visibleWatches.some(w => w.id === args.id && w.managed)) return undefined;
      const rec = await ctx.use.watches[0].publish(args);
      return `watch:${rec.id}`;
    }
    if (action.name === "resolve_watch" && ctx.use.watches[0]) {
      const args = resolveWatchArgs.parse(action.input);
      if (!visibleWatches.some((w) => w.id === args.id && !w.managed)) return undefined;
      await ctx.use.watches[0].resolve(args);
      return `resolved:${args.id}`;
    }
    if (action.name === "set_relation" && ctx.use.relations[0]) {
      const args = setRelationArgs.parse(action.input);
      await ctx.use.relations[0].set({ from: actor.name, ...args });
      return `relation:${args.to}`;
    }
    if (action.name === "begin_quest" && ctx.use.plots[0]) {
      const args = beginQuestArgs.parse(action.input);
      await ctx.use.plots[0].begin({ ...args, giver: actor.name });
      return `quest:${args.quest}`;
    }
    if (action.name === "enter_scene" && ctx.use.scenes[0]) {
      const args = enterSceneArgs.parse(action.input);
      await ctx.use.scenes[0].cast({
        enter: [actor.id],
        ...(args.expression ? { expressions: { [actor.id]: args.expression } } : {}),
        ...(args.mood !== undefined ? { mood: args.mood } : {}),
      });
      return "entered_scene";
    }
    if (action.name === "leave_scene" && ctx.use.scenes[0]) {
      const args = leaveSceneArgs.parse(action.input);
      await ctx.use.scenes[0].cast({ leave: [actor.id], ...(args.mood !== undefined ? { mood: args.mood } : {}) });
      return "left_scene";
    }
    if (action.name === "offer_item") {
      const args = offerItemArgs.parse(action.input);
      const catalogItem = actor.inventory.find((entry) => same(entry.item, args.item));
      if (!catalogItem) return undefined;
      const note = (args.note ?? catalogItem.about ?? "").trim();
      await ctx.show({
        type: "text",
        text: catalogItem.price !== undefined
          ? (note ? { key: "offer_priced_note", values: { actor: actor.name, item: catalogItem.item, price: catalogItem.price, note } }
            : { key: "offer_priced", values: { actor: actor.name, item: catalogItem.item, price: catalogItem.price } })
          : (note ? { key: "offer_plain_note", values: { actor: actor.name, item: catalogItem.item, note } }
            : { key: "offer_plain", values: { actor: actor.name, item: catalogItem.item } }),
      });
      return `offered:${catalogItem.item}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Optional autonomous role-pack character & faction agents.
 * Compatible with every narrator mode; zero extra LLM calls when disabled or unconfigured.
 */
export default definePlugin({ id: "official.actors", uses, state, settings })
  .provide(signals, {
    async changed(ev, ctx) {
      if (!ctx.settings.enabled || ctx.settings.actors.length === 0) return null;
      const sourceActor = actingActor.get(ctx.signal);
      const queued = await ctx.state.get("pendingTriggers");
      const next = [
        ...queued,
        {
          kind: ev.kind,
          watchId: ev.record.id,
          target: ev.record.target,
          state: ev.record.state,
          ...(ev.reason ? { reason: ev.reason } : {}),
          ...(sourceActor ? { sourceActor } : {}),
          consumedBy: [],
        },
      ].slice(-16);
      await ctx.state.set("pendingTriggers", next);
      return null;
    },
  })
  .provide(after, {
    async after({ before, news, story }, ctx) {
      const { enabled, maxPerTurn, actors } = ctx.settings;
      if (!enabled || actors.length === 0) {
        if ((await ctx.state.get("lastPresent")).length > 0) await ctx.state.set("lastPresent", []);
        if (await ctx.state.get("lastStory")) await ctx.state.set("lastStory", "");
        return null;
      }
      const [curScene, lastPresent, lastStory] = await Promise.all([
        ctx.use.scenes[0]?.current(null),
        ctx.state.get("lastPresent"),
        ctx.state.get("lastStory"),
      ]);
      const presentList = curScene?.present ?? [];
      // Match strictly by exact case-sensitive actor ID so distinct scene or lore identities can never cross-bleed.
      const isPresent = (a: ActorSpec): boolean => presentList.some((p) => p.id === a.id);
      // Require exact full-string equality with the last observed story so off/on gaps with equal-length templated prose never leak [before].
      const contiguous = Boolean(before && lastStory && before === lastStory);
      const prevPresentSet = contiguous ? new Set(lastPresent) : new Set<string>();
      const currentPresentIds = actors.filter(isPresent).map((a) => a.id);
      if (currentPresentIds.length !== lastPresent.length || currentPresentIds.some((id, idx) => id !== lastPresent[idx])) {
        await ctx.state.set("lastPresent", currentPresentIds);
      }
      if (story !== lastStory) await ctx.state.set("lastStory", story);
      const evaluator = ctx.use.agents[0];
      if (maxPerTurn === 0 || !evaluator || isStartNews(news)) return null;
      const locks = await Promise.all(ctx.use.activities.map((a) => a.locked(null)));
      if (locks.some((l) => l.locked)) return null;

      const [pending, activeWatches, now, profiles, allMemory, cursor] = await Promise.all([
        ctx.state.get("pendingTriggers"),
        ctx.use.watches[0]?.list({}) ?? Promise.resolve([]),
        ctx.use.time[0]?.now(null),
        ctx.use.lores[0]?.profiles({ ids: actors.map((a) => a.id) }) ?? Promise.resolve([] as LoreProfile[]),
        ctx.state.get("memory"),
        ctx.state.get("cursor"),
      ]);

      const nameCounts = new Map<string, number>();
      for (const a of actors) nameCounts.set(a.name.toLowerCase(), (nameCounts.get(a.name.toLowerCase()) ?? 0) + 1);
      const uniqueName = (a: ActorSpec) => (nameCounts.get(a.name.toLowerCase()) ?? 0) === 1;
      const profileOf = (a: ActorSpec): LoreProfile | undefined => profiles.find((p) => p.id === a.id);

      const isGm = news.startsWith("[gm]"), isPlayerTurn = news.startsWith("[player]") || isGm;
      const rawInput = news.startsWith("[player]") ? news.slice("[player]".length).trim() : isGm && story.trim() ? `[party]\n${story}` : undefined;
      const playerInput = rawInput ? clipText(rawInput, MAX_INPUT) : undefined;
      const sceneText = `${news}\n${story}`;

      const triggerMatchesActor = (a: ActorSpec, t: z.output<typeof triggerSchema>): boolean => {
        if (t.sourceActor === a.id || t.consumedBy.includes(a.id)) return false;
        const cues = a.when ? a.when.split(/[\s,\uFF0C\u3001;\uFF1B]+/).filter((w) => w.length >= 2) : [];
        return (
          same(t.target, a.id) ||
          (uniqueName(a) && same(t.target, a.name)) ||
          (!a.presentOnly && (cues.length === 0 || mentions(`${t.target} ${t.state}`, cues)))
        );
      };

      const isEligible = (a: ActorSpec): boolean => {
        const present = isPresent(a);
        if (a.presentOnly && !present) return false;
        const prof = profileOf(a);
        const names = [a.id, ...(uniqueName(a) ? [a.name] : []), ...(prof?.keys ?? [])];
        const hasWatch = activeWatches.some((w) => same(w.target, a.id) || (uniqueName(a) && same(w.target, a.name)));
        const hasTrigger = pending.some((t) => triggerMatchesActor(a, t));
        // Absent actors only wake on fresh relevant signals so unchanged watches never poll every turn.
        if (!present) return hasTrigger;
        return isPlayerTurn || mentions(sceneText, names) || hasTrigger || hasWatch;
      };

      // Rotate over the stable configured actor order so cursor advances predictably across turns.
      const startIdx = cursor % actors.length;
      const ordered = [...actors.slice(startIdx), ...actors.slice(0, startIdx)];
      const selected = ordered.filter(isEligible).slice(0, maxPerTurn);
      const selectedIds = new Set(selected.map((a) => a.id));

      // Preserve triggers for eligible actors that did not get a turn slot this round; prune triggers once consumed by all matching actors.
      if (pending.length > 0) {
        const remaining = pending
          .map((t) => {
            const newlyConsumed = selected.filter((a) => triggerMatchesActor(a, t)).map((a) => a.id);
            return newlyConsumed.length > 0 ? { ...t, consumedBy: [...t.consumedBy, ...newlyConsumed] } : t;
          })
          .filter((t) => actors.some((a) => triggerMatchesActor(a, t)))
          .slice(-16);
        await ctx.state.set("pendingTriggers", remaining);
      }
      if (selected.length === 0) return null;

      const lastRan = actors.findIndex((a) => a.id === selected.at(-1)!.id);
      await ctx.state.set("cursor", (lastRan + 1) % actors.length);

      let currentWatches = activeWatches;
      for (const actor of selected) {
        const tools = buildTools(ctx, actor);
        if (tools.length === 0) continue;
        const present = isPresent(actor);
        const wasPresent = prevPresentSet.has(actor.id);
        const prof = profileOf(actor);
        const ownMemory = allMemory.filter((m) => m.actor === actor.id).slice(-8);
        const ownTriggers = pending.filter((t) => triggerMatchesActor(actor, t));
        const contextParts = [
          ...(present && wasPresent && before ? [`[before]\n${before}`] : []),
          ...(present && (isGm ? news : story) ? [`[scene_passage]\n${isGm ? news : story}`] : []),
          ...(currentWatches.length > 0 ? [`[ongoing_states]\n${currentWatches.map(formatWatchLine).join("\n")}`] : []),
          ...(ownTriggers.length > 0 ? [`[recent_signals]\n${ownTriggers.map((t) => `${t.kind} ${t.target}: ${t.state}`).join("\n")}`] : []),
          ...(ownMemory.length > 0 ? [`[actor_memory]\n${ownMemory.map((m) => `step ${m.step}: ${m.summary}`).join("\n")}`] : []),
        ];
        const actorState: Json = {
          actor: {
            id: actor.id,
            name: actor.name,
            present,
            goals: actor.goals,
            ...(actor.when ? { when: actor.when } : {}),
            ...(prof ? { voice: prof.voice ?? "", rules: prof.rules, secrets: prof.secrets } : {}),
            ...(actor.inventory.length > 0 ? { catalog: actor.inventory } : {}),
          },
          ...(now ? { time: now.formatted } : {}),
          ...(present && curScene ? { scene: { place: curScene.place, placeName: curScene.placeName ?? null, present: curScene.present.map((p) => p.name) } } : {}),
        };
        const proposed = await evaluator.act({
          role: clipText(ctx.t("actor_role", { name: actor.name, role: actor.role }), 1_600),
          evidence: {
            state: actorState,
            context: clipText(contextParts.join("\n\n"), MAX_CONTEXT),
            ...(present && playerInput ? { input: playerInput } : {}),
          },
          tools,
          limit: 2,
          purpose: "actor",
        });
        const done: string[] = [];
        actingActor.set(ctx.signal, actor.id);
        try {
          for (const call of proposed.actions) {
            const summary = await executeAction(ctx, actor, call, currentWatches);
            if (summary) done.push(summary);
          }
        } finally {
          actingActor.delete(ctx.signal);
        }
        if (done.length > 0) {
          await ctx.state.append("memory", { actor: actor.id, step: ctx.step.seq, summary: done.join(", ") });
          if (ctx.use.watches[0] && selectedIds.size > 1) currentWatches = await ctx.use.watches[0].list({});
        }
      }
      return null;
    },
  });
