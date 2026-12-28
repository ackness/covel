import { z } from "zod";
import { definePlugin, every, fail, keyed, view, type BlockInput, type Ctx, type Json, type Text } from "#kernel";
import { after } from "#contracts/after";
import { agent, clipText, isStartNews, MAX_CONTEXT, MAX_INPUT, MAX_QUESTION } from "#contracts/agent";
import { facts } from "#contracts/facts";
import { items } from "#contracts/items";
import { scene } from "#contracts/scene";
import { sheet } from "#contracts/sheet";
import { time } from "#contracts/time";
import { readValues, values } from "#contracts/values";
import { formatWatchLine, signals, watch, watchIdSchema, watchOutcomeSchema, watchRecordSchema, type WatchOutcome, type WatchRecord, type WatchSignal } from "#contracts/watch";

const BATCH_SIZE = 8;
const MAX_REVIEW_PER_CALL = 16;

const initialItemSchema = z.strictObject({
  id: watchIdSchema.optional(),
  target: z.string().trim().min(1).max(80),
  state: z.string().trim().min(1).max(240),
  impact: z.string().trim().min(1).max(240).optional(),
  endWhen: z.string().trim().min(1).max(240).optional(),
});

const settings = z
  .strictObject({
    initial: z.array(initialItemSchema).default([]).meta({ description: "Initial ongoing states present when play begins", grows: true }),
    autoReview: z.boolean().default(true).describe("Automatically review active states after each turn"),
    maxActive: z.int().min(1).max(100).default(40).describe("Maximum simultaneously active watched states"),
  })
  .refine(({ initial }) => {
    const ids = initial.map((item, i) => initialId(i, item.id));
    return new Set(ids).size === ids.length;
  }, "initial watch entries must have distinct ids");

const uses = {
  agents: every(agent),
  signals: every(signals),
  time: every(time),
  providers: every(values),
  sheet: every(sheet),
  items: every(items),
  scenes: every(scene),
};

const state = {
  items: keyed(watchRecordSchema),
  seededCount: z.int().min(0).default(0),
  reviewCursor: z.int().min(0).default(0),
};

type C = Ctx<typeof uses, typeof state, typeof settings>;

// Per-step in-flight tracking keyed by the kernel's unique per-step AbortSignal (zero Step.changes pollution, zero cross-game sharing).
const dispatching = new WeakMap<AbortSignal, number>();
const touchedInStep = new WeakMap<AbortSignal, Set<string>>();

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const optStr = (v?: string) => (v && v.trim() ? v.trim() : undefined);

function assertNotDispatching(ctx: C): void {
  if ((dispatching.get(ctx.signal) ?? 0) > 0) {
    throw fail("conflict", "Cannot modify watch records while signals@1/changed is dispatching");
  }
}

function markTouched(ctx: C, id: string): void {
  let set = touchedInStep.get(ctx.signal);
  if (!set) {
    set = new Set();
    touchedInStep.set(ctx.signal, set);
  }
  set.add(id);
}

async function notify(ctx: C, ev: WatchSignal): Promise<void> {
  if (ctx.use.signals.length === 0) return;
  const depth = dispatching.get(ctx.signal) ?? 0;
  dispatching.set(ctx.signal, depth + 1);
  try {
    for (const listener of ctx.use.signals) await listener.changed(ev);
  } finally {
    if (depth === 0) dispatching.delete(ctx.signal);
    else dispatching.set(ctx.signal, depth);
  }
}

function initialId(index: number, raw?: string): string {
  return raw ?? `init-${index + 1}`;
}

async function ensureSeeded(ctx: C): Promise<void> {
  const count = await ctx.state.get("seededCount");
  const list = ctx.settings.initial;
  if (count >= list.length) return;
  const existing = await ctx.state.get("items");
  const now = await ctx.use.time[0]?.now(null);
  for (let i = count; i < list.length; i++) {
    const item = list[i]!;
    const id = initialId(i, item.id);
    if (Object.hasOwn(existing, id)) continue;
    const record: WatchRecord = {
      id,
      target: item.target,
      state: item.state,
      ...(item.impact ? { impact: item.impact } : {}),
      ...(item.endWhen ? { endWhen: item.endWhen } : {}),
      since: ctx.step.seq,
      ...(now?.formatted ? { sinceTime: clipText(now.formatted, 120) } : {}),
    };
    await ctx.state.put("items", id, record);
    existing[id] = record;
  }
  await ctx.state.set("seededCount", list.length);
}

async function readActive(ctx: C): Promise<WatchRecord[]> {
  const [stored, seededCount] = await Promise.all([ctx.state.get("items"), ctx.state.get("seededCount")]);
  const map = new Map<string, WatchRecord>(Object.entries(stored));
  for (let i = seededCount; i < ctx.settings.initial.length; i++) {
    const item = ctx.settings.initial[i]!;
    const id = initialId(i, item.id);
    if (map.has(id)) continue;
    map.set(id, {
      id,
      target: item.target,
      state: item.state,
      ...(item.impact ? { impact: item.impact } : {}),
      ...(item.endWhen ? { endWhen: item.endWhen } : {}),
      since: 0,
    });
  }
  return [...map.values()].sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
}

async function collectPublicState(ctx: C): Promise<Json> {
  const [rawVals, hiddenLists, now, curScene, carried] = await Promise.all([
    ctx.use.providers.length > 0 ? readValues(ctx.use.providers) : Promise.resolve(new Map<string, number | string>()),
    ctx.use.sheet.length > 0 ? Promise.all(ctx.use.sheet.map((s) => s.hidden(null))) : Promise.resolve([]),
    ctx.use.time[0]?.now(null),
    ctx.use.scenes[0]?.current(null),
    ctx.use.items[0]?.list(null),
  ]);
  const hidden = new Set(hiddenLists.flat());
  const publicVals = Object.fromEntries([...rawVals.entries()].filter(([k]) => !hidden.has(k)));
  return {
    ...(now ? { time: { day: now.day, part: now.part, days: now.days, elapsed: now.elapsed, formatted: now.formatted } } : {}),
    ...(Object.keys(publicVals).length > 0 ? { values: publicVals } : {}),
    ...(curScene ? { scene: { place: curScene.place, placeName: curScene.placeName ?? null, present: curScene.present.map((p) => p.name) } } : {}),
    ...(carried ? { items: carried.map((i) => ({ id: i.id, name: i.name, count: i.count, equipped: i.equipped })) } : {}),
  };
}

async function runReview(
  ctx: C,
  input: { context: string; input?: string; state?: Json },
  skipIds?: ReadonlySet<string>,
): Promise<{ checked: number; changed: WatchSignal[] }> {
  assertNotDispatching(ctx);
  await ensureSeeded(ctx);
  const evaluator = ctx.use.agents[0];
  const all = (await readActive(ctx)).filter((r) => !skipIds?.has(r.id));
  if (!evaluator || all.length === 0) return { checked: 0, changed: [] };

  // Prioritize records with explicit endWhen conditions, rotating with a persisted cursor so large boards never starve tail entries.
  const ranked = [...all.filter((r) => Boolean(r.endWhen)), ...all.filter((r) => !r.endWhen)];
  const cursor = (await ctx.state.get("reviewCursor")) % ranked.length;
  const ordered = [...ranked.slice(cursor), ...ranked.slice(0, cursor)].slice(0, MAX_REVIEW_PER_CALL);
  await ctx.state.set("reviewCursor", ranked.length > MAX_REVIEW_PER_CALL ? (cursor + ordered.length) % ranked.length : 0);

  const authoritativeState = input.state ?? (await collectPublicState(ctx));
  const clippedContext = clipText(input.context, MAX_CONTEXT);
  const clippedInput = input.input ? clipText(input.input, MAX_INPUT) : undefined;
  const changed: WatchSignal[] = [];

  for (let i = 0; i < ordered.length; i += BATCH_SIZE) {
    const batch = ordered.slice(i, i + BATCH_SIZE);
    const questions = batch.map((rec) => ({
      id: rec.id,
      question: clipText(
        ctx.t("review_question", {
          target: clipText(rec.target, 60),
          state: clipText(rec.state, 160),
          impact: rec.impact ? clipText(rec.impact, 120) : "-",
          endWhen: rec.endWhen ? clipText(rec.endWhen, 140) : "-",
          since: rec.sinceTime ? clipText(rec.sinceTime, 60) : String(rec.since),
        }),
        MAX_QUESTION,
      ),
      choices: ["keep", "completed", "expired", "cleared"],
    }));
    const verdicts = await evaluator.judge({
      role: ctx.t("review_role"),
      evidence: {
        state: authoritativeState,
        context: clippedContext,
        ...(clippedInput ? { input: clippedInput } : {}),
      },
      questions,
      purpose: "judge",
    });
    const byId = new Map(batch.map((r) => [r.id, r]));
    for (const v of verdicts) {
      if (!v.choice || v.choice === "keep") continue;
      const parsed = watchOutcomeSchema.safeParse(v.choice);
      if (!parsed.success) continue;
      const record = byId.get(v.id);
      if (!record) continue;
      const live = await ctx.state.entry("items", record.id);
      if (!live) continue;
      await ctx.state.del("items", record.id);
      const ev: WatchSignal = {
        kind: parsed.data as WatchOutcome,
        record: live,
        ...(v.reason ? { reason: v.reason } : {}),
      };
      await notify(ctx, ev);
      changed.push(ev);
    }
  }
  return { checked: ordered.length, changed };
}

/**
 * Domain-agnostic board of natural-language ongoing states with batched semantic review
 * and synchronous transactional change signals. Public facts only; secrets stay in owning plugins.
 */
export default definePlugin({ id: "official.watch", uses, state, settings })
  .provide(watch, {
    async publish(input, ctx) {
      assertNotDispatching(ctx);
      await ensureSeeded(ctx);
      const existingMap = await ctx.state.get("items");
      const existing = input.id ? existingMap[input.id] : undefined;
      if (!existing && Object.keys(existingMap).length >= ctx.settings.maxActive) {
        throw fail("conflict", `At most ${ctx.settings.maxActive} active watched states are allowed`);
      }
      const id = input.id ?? ctx.id("watch", (candidate) => Object.hasOwn(existingMap, candidate));
      const impact = input.impact === undefined ? existing?.impact : optStr(input.impact);
      const endWhen = input.endWhen === undefined ? existing?.endWhen : optStr(input.endWhen);
      const now = existing ? undefined : await ctx.use.time[0]?.now(null);
      const sinceTime = existing ? existing.sinceTime : (() => { const f = now?.formatted; return f ? clipText(f, 120) : undefined; })();
      const record: WatchRecord = {
        id,
        target: input.target,
        state: input.state,
        ...(impact ? { impact } : {}),
        ...(endWhen ? { endWhen } : {}),
        since: existing ? existing.since : ctx.step.seq,
        ...(sinceTime ? { sinceTime } : {}),
      };
      await ctx.state.put("items", id, record);
      await notify(ctx, { kind: existing ? "updated" : "published", record });
      markTouched(ctx, id);
      return record;
    },

    async resolve({ id, outcome, reason }, ctx) {
      assertNotDispatching(ctx);
      await ensureSeeded(ctx);
      const existing = await ctx.state.entry("items", id);
      if (!existing) throw fail("not_found", `No active watch "${id}"`);
      await ctx.state.del("items", id);
      await notify(ctx, { kind: outcome, record: existing, ...(reason ? { reason } : {}) });
      markTouched(ctx, id);
      return existing;
    },

    async list({ target }, ctx) {
      const all = await readActive(ctx);
      return target ? all.filter((r) => same(r.target, target)) : all;
    },

    review: (input, ctx) => runReview(ctx, input),
  })
  .provide(after, {
    async after({ before, news, story }, ctx) {
      if (!ctx.settings.autoReview || isStartNews(news)) return null;
      const playerInput = news.startsWith("[player]") ? news.slice("[player]".length).trim() : undefined;
      const context = [
        before ? `[before]\n${before}` : "",
        !playerInput && news ? news : "",
        story ? `[narrator]\n${story}` : "",
      ].filter(Boolean).join("\n\n");
      if (!context) return null;
      await runReview(ctx, { context, ...(playerInput ? { input: playerInput } : {}) }, touchedInStep.get(ctx.signal));
      return null;
    },
  })
  .provide(facts, {
    async tell(_, ctx) {
      await ensureSeeded(ctx);
      const active = await readActive(ctx);
      return Object.fromEntries(active.map((r) => [`watch/${r.id}`, ctx.t("fact_line", { line: formatWatchLine(r) })]));
    },
    async check(_, ctx) {
      const active = await readActive(ctx);
      const current = active.length > 0
        ? [ctx.t("active_list"), ...active.map((r) => `- ${formatWatchLine(r)}`)].join("\n")
        : "";
      return { rules: ctx.t("check_rules"), current };
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const active = await readActive(ctx);
      if (active.length === 0) return [];
      const rows: { name: Text; value: Text }[] = active.map((r) => {
        const value: Text = r.impact && r.endWhen
          ? { key: "row_both", values: { state: r.state, impact: r.impact, endWhen: r.endWhen } }
          : r.impact
            ? { key: "row_impact", values: { state: r.state, impact: r.impact } }
            : r.endWhen
              ? { key: "row_end", values: { state: r.state, endWhen: r.endWhen } }
              : r.state;
        return { name: r.target, value };
      });
      const blocks: { place: "panel"; block: BlockInput }[] = [];
      for (let i = 0; i < rows.length; i += 100) {
        blocks.push({
          place: "panel",
          block: {
            type: "card",
            title: { key: "panel_title", values: { count: active.length } },
            rows: rows.slice(i, i + 100),
          },
        });
      }
      return blocks;
    },
  });
