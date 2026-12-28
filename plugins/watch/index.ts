import { z } from "zod";
import { definePlugin, every, fail, keyed, view, type BlockInput, type Ctx, type Json, type Text } from "#kernel";
import { after } from "#contracts/after";
import { agent, clipText, isStartNews, MAX_CONTEXT, MAX_INPUT, MAX_QUESTION } from "#contracts/agent";
import { persona } from "#contracts/character";
import { facts } from "#contracts/facts";
import { items } from "#contracts/items";
import { scene } from "#contracts/scene";
import { sheet } from "#contracts/sheet";
import { time } from "#contracts/time";
import { readValues, values } from "#contracts/values";
import { formatWatchLine, signals, watch, watchIdSchema, watchOutcomeSchema, watchRecordSchema, type WatchOutcome, type WatchRecord, type WatchSignal } from "#contracts/watch";

const BATCH_SIZE = 8;
const MAX_REVIEW_PER_CALL = 16;
const MAX_STAGED_BATCH_CHARS = 2_400;
const BASE_SCOPE_TARGETS = ["player", "you", "party", "all", "world", "scene", "global", "everyone"] as const;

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
  identities: every(persona),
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
const pendingUpdates = new WeakMap<AbortSignal, Map<string, WatchRecord>>();

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const optStr = (v?: string) => (v && v.trim() ? v.trim() : undefined);
const autoVerified = (ctx: C) => ctx.settings.autoReview && ctx.use.agents.length > 0;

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

async function readPublicValues(ctx: C): Promise<Record<string, number | string>> {
  if (ctx.use.providers.length === 0) return {};
  const [rawVals, hiddenLists] = await Promise.all([
    readValues(ctx.use.providers),
    ctx.use.sheet.length > 0 ? Promise.all(ctx.use.sheet.map((s) => s.hidden(null))) : Promise.resolve([]),
  ]);
  const hidden = new Set(hiddenLists.flat());
  return Object.fromEntries([...rawVals.entries()].filter(([k]) => !hidden.has(k)));
}

async function readPlayerNames(ctx: C): Promise<string[]> {
  if (ctx.use.identities.length === 0) return [];
  const names = await Promise.all(ctx.use.identities.map((p) => p.name(null)));
  return names.map((n) => n?.trim() ?? "").filter(Boolean);
}

async function collectPublicState(ctx: C): Promise<Json> {
  const [publicVals, playerNames, now, curScene, carried] = await Promise.all([
    readPublicValues(ctx),
    readPlayerNames(ctx),
    ctx.use.time[0]?.now(null),
    ctx.use.scenes[0]?.current(null),
    ctx.use.items[0]?.list(null),
  ]);
  return {
    ...(playerNames[0] ? { playerName: playerNames[0] } : {}),
    ...(now ? { time: { day: now.day, part: now.part, days: now.days, elapsed: now.elapsed, formatted: now.formatted } } : {}),
    ...(Object.keys(publicVals).length > 0 ? { values: publicVals } : {}),
    ...(curScene ? { scene: { place: curScene.place, placeName: curScene.placeName ?? null, present: curScene.present.map((p) => p.name) } } : {}),
    ...(carried ? { items: carried.map((i) => ({ id: i.id, name: i.name, count: i.count, equipped: i.equipped })) } : {}),
  };
}

async function filterPlayerScope(ctx: C, all: WatchRecord[], extra: readonly string[] = []): Promise<WatchRecord[]> {
  if (all.length === 0) return [];
  const [publicVals, playerNames, curScene, carried] = await Promise.all([
    readPublicValues(ctx),
    readPlayerNames(ctx),
    ctx.use.scenes[0]?.current(null),
    ctx.use.items[0]?.list(null),
  ]);
  const targets = new Set<string>();
  const add = (value: string | null | undefined) => {
    const clean = value?.trim().toLowerCase();
    if (clean) targets.add(clean);
  };
  for (const t of BASE_SCOPE_TARGETS) add(t);
  for (const t of ctx.t("scope_targets").split(",")) add(t);
  for (const name of playerNames) add(name);
  if (typeof publicVals.place === "string") add(publicVals.place);
  add(curScene?.place);
  add(curScene?.placeName);
  for (const item of carried ?? []) if (item.equipped) { add(item.id); add(item.name); }
  for (const t of extra) add(t);
  return all.filter((r) => targets.has(r.target.trim().toLowerCase()));
}

const proposalPayload = (p: WatchRecord) => ({
  id: p.id, target: p.target, state: p.state, ...(p.impact ? { impact: p.impact } : {}), ...(p.endWhen ? { endWhen: p.endWhen } : {}),
});

function buildReviewBatches(ordered: readonly WatchRecord[], staged?: ReadonlyMap<string, WatchRecord>): WatchRecord[][] {
  const batches: WatchRecord[][] = [];
  let cur: WatchRecord[] = [];
  let stagedChars = 2;
  for (const rec of ordered) {
    const proposed = staged?.get(rec.id);
    const addChars = proposed ? JSON.stringify(proposalPayload(proposed)).length + 1 : 0;
    if (cur.length > 0 && (cur.length >= BATCH_SIZE || (addChars > 0 && stagedChars + addChars > MAX_STAGED_BATCH_CHARS))) {
      batches.push(cur);
      cur = [];
      stagedChars = 2;
    }
    cur.push(rec);
    stagedChars += addChars;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

async function runReview(
  ctx: C,
  input: { context: string; input?: string; state?: Json; auto?: boolean; scope?: "player"; extra?: readonly string[] },
  skipIds?: ReadonlySet<string>,
  staged?: ReadonlyMap<string, WatchRecord>,
  stagedOnly = false,
): Promise<{ checked: number; changed: WatchSignal[] }> {
  if (input.auto && !ctx.settings.autoReview) return { checked: 0, changed: [] };
  assertNotDispatching(ctx);
  await ensureSeeded(ctx);
  const evaluator = ctx.use.agents[0];
  let all = (await readActive(ctx)).filter((r) => staged?.has(r.id) || (!stagedOnly && !skipIds?.has(r.id)));
  if (input.scope === "player") all = await filterPlayerScope(ctx, all, input.extra);
  if (!evaluator || all.length === 0) return { checked: 0, changed: [] };

  // Always review staged model updates first, then rotate remaining records (prioritizing endWhen) with a persisted cursor.
  const stagedList = staged ? all.filter((r) => staged.has(r.id)) : [];
  const rest = staged ? all.filter((r) => !staged.has(r.id)) : all;
  const rankedRest = [...rest.filter((r) => Boolean(r.endWhen)), ...rest.filter((r) => !r.endWhen)];
  let ordered = [...stagedList, ...rankedRest];
  if (input.scope !== "player") {
    const room = Math.max(0, MAX_REVIEW_PER_CALL - stagedList.length);
    let orderedRest: WatchRecord[] = [];
    if (rankedRest.length > 0 && room > 0) {
      const cursor = (await ctx.state.get("reviewCursor")) % rankedRest.length;
      orderedRest = [...rankedRest.slice(cursor), ...rankedRest.slice(0, cursor)].slice(0, room);
      await ctx.state.set("reviewCursor", rankedRest.length > room ? (cursor + orderedRest.length) % rankedRest.length : 0);
    }
    ordered = [...stagedList, ...orderedRest].slice(0, MAX_REVIEW_PER_CALL);
  }

  const authoritativeState = input.state ?? (await collectPublicState(ctx));
  const clippedContext = clipText(input.context, MAX_CONTEXT);
  const clippedInput = input.input ? clipText(input.input, MAX_INPUT) : undefined;
  const changed: WatchSignal[] = [];

  for (const batch of buildReviewBatches(ordered, staged)) {
    const batchProposals = batch.flatMap((rec) => {
      const p = staged?.get(rec.id);
      return p ? [proposalPayload(p)] : [];
    });
    let batchInput = clippedInput;
    if (batchProposals.length > 0) {
      const proposalBlock = `[proposed_updates]\n${JSON.stringify(batchProposals)}`;
      const remain = MAX_INPUT - proposalBlock.length - 2;
      const playerPart = clippedInput && remain > 40 ? clipText(clippedInput, remain) : "";
      batchInput = playerPart ? `${proposalBlock}\n\n${playerPart}` : proposalBlock;
    }
    const questions = batch.map((rec) => {
      const hasProposal = Boolean(staged?.has(rec.id));
      return {
        id: rec.id,
        question: clipText(
          hasProposal
            ? ctx.t("review_update_question", {
                id: rec.id,
                target: clipText(rec.target, 60),
                state: clipText(rec.state, 160),
                impact: rec.impact ? clipText(rec.impact, 100) : "-",
                endWhen: rec.endWhen ? clipText(rec.endWhen, 100) : "-",
              })
            : ctx.t("review_question", {
                target: clipText(rec.target, 60),
                state: clipText(rec.state, 160),
                impact: rec.impact ? clipText(rec.impact, 120) : "-",
                endWhen: rec.endWhen ? clipText(rec.endWhen, 140) : "-",
                since: rec.sinceTime ? clipText(rec.sinceTime, 60) : String(rec.since),
              }),
          MAX_QUESTION,
        ),
        choices: hasProposal ? ["keep", "update", "completed", "expired", "cleared"] : ["keep", "completed", "expired", "cleared"],
      };
    });
    const verdicts = await evaluator.judge({
      role: ctx.t("review_role"),
      evidence: {
        state: authoritativeState,
        context: clippedContext,
        ...(batchInput ? { input: batchInput } : {}),
      },
      questions,
      purpose: "judge",
    });
    const byId = new Map(batch.map((r) => [r.id, r]));
    for (const v of verdicts) {
      if (!v.choice || v.choice === "keep") continue;
      const record = byId.get(v.id);
      if (!record) continue;
      const live = await ctx.state.entry("items", record.id);
      if (!live) continue;
      const proposed = staged?.get(record.id);
      if (v.choice === "update" && proposed) {
        await ctx.state.put("items", record.id, proposed);
        const ev: WatchSignal = { kind: "updated", record: proposed, ...(v.reason ? { reason: v.reason } : {}) };
        await notify(ctx, ev);
        changed.push(ev);
        continue;
      }
      const parsed = watchOutcomeSchema.safeParse(v.choice);
      if (!parsed.success) continue;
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
      const base = (input.id ? pendingUpdates.get(ctx.signal)?.get(input.id) : undefined) ?? existing;
      if (ctx.caller === "model" && existing && !same(existing.target, input.target)) {
        throw fail("not_allowed", "Cannot retarget an existing ongoing state");
      }
      if (!existing && Object.keys(existingMap).length >= ctx.settings.maxActive) {
        throw fail("conflict", `At most ${ctx.settings.maxActive} active watched states are allowed`);
      }
      const id = input.id ?? ctx.id("watch", (candidate) => Object.hasOwn(existingMap, candidate));
      const impact = input.impact === undefined ? base?.impact : optStr(input.impact);
      const endWhen = input.endWhen === undefined ? base?.endWhen : optStr(input.endWhen);
      const now = existing ? undefined : await ctx.use.time[0]?.now(null);
      const sinceTime = existing ? existing.sinceTime : (() => { const f = now?.formatted; return f ? clipText(f, 120) : undefined; })();
      const record: WatchRecord = {
        id,
        target: existing && ctx.caller === "model" ? existing.target : input.target,
        state: input.state,
        ...(impact ? { impact } : {}),
        ...(endWhen ? { endWhen } : {}),
        since: existing ? existing.since : ctx.step.seq,
        ...(sinceTime ? { sinceTime } : {}),
      };
      if (
        existing &&
        existing.target === record.target &&
        existing.state === record.state &&
        existing.impact === record.impact &&
        existing.endWhen === record.endWhen
      ) {
        pendingUpdates.get(ctx.signal)?.delete(id);
        return existing;
      }
      if (ctx.caller === "model" && existing && autoVerified(ctx)) {
        if (`[proposed_updates]\n${JSON.stringify([proposalPayload(record)])}`.length > MAX_INPUT) {
          throw fail("invalid_input", "Proposed ongoing state update is too large to review safely");
        }
        let map = pendingUpdates.get(ctx.signal);
        if (!map) {
          map = new Map();
          pendingUpdates.set(ctx.signal, map);
        }
        if (!map.has(id) && map.size >= MAX_REVIEW_PER_CALL) {
          throw fail("conflict", `At most ${MAX_REVIEW_PER_CALL} ongoing state updates can be verified per turn`);
        }
        map.set(id, record);
        return record;
      }
      pendingUpdates.get(ctx.signal)?.delete(id);
      await ctx.state.put("items", id, record);
      await notify(ctx, { kind: existing ? "updated" : "published", record });
      markTouched(ctx, id);
      return record;
    },

    async resolve({ id, outcome, reason }, ctx) {
      if (ctx.caller === "model" && autoVerified(ctx)) {
        throw fail("not_allowed", "Ongoing states are verified automatically after the turn");
      }
      assertNotDispatching(ctx);
      await ensureSeeded(ctx);
      const existing = await ctx.state.entry("items", id);
      if (!existing) throw fail("not_found", `No active watch "${id}"`);
      pendingUpdates.get(ctx.signal)?.delete(id);
      await ctx.state.del("items", id);
      await notify(ctx, { kind: outcome, record: existing, ...(reason ? { reason } : {}) });
      markTouched(ctx, id);
      return existing;
    },

    async list({ target, scope, extra }, ctx) {
      const all = await readActive(ctx);
      if (scope === "player") return filterPlayerScope(ctx, all, extra);
      return target ? all.filter((r) => same(r.target, target)) : all;
    },

    review: (input, ctx) => runReview(ctx, input),
    autoReview: (_, ctx) => Promise.resolve(autoVerified(ctx)),
  })
  .provide(after, {
    async after({ before, news, story }, ctx) {
      const staged = pendingUpdates.get(ctx.signal);
      try {
        const startup = isStartNews(news);
        if (!ctx.settings.autoReview || (startup && !staged?.size)) return null;
        const playerInput = news.startsWith("[player]") ? news.slice("[player]".length).trim() : undefined;
        const context = [
          before ? `[before]\n${before}` : "",
          !playerInput && news ? news : "",
          story ? `[narrator]\n${story}` : "",
        ].filter(Boolean).join("\n\n");
        if (!context) return null;
        await runReview(ctx, { context, ...(playerInput ? { input: playerInput } : {}) }, touchedInStep.get(ctx.signal), staged, startup);
        return null;
      } finally {
        pendingUpdates.delete(ctx.signal);
      }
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
      const auto = autoVerified(ctx);
      const current = active.length > 0
        ? [ctx.t(auto ? "active_list_auto" : "active_list"), ...active.map((r) => `- ${formatWatchLine(r)}`)].join("\n")
        : "";
      return { rules: ctx.t(auto ? "check_rules_auto" : "check_rules"), current };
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
