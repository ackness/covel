import { z } from "zod";
import { definePlugin, every, fail, keyed, view, type Ctx, type Json, type Text } from "#kernel";
import { after } from "#contracts/after";
import { agent, canonicalJson, clipText, isStartNews, MAX_CONTEXT, MAX_INPUT, MAX_QUESTION, passageEvidence } from "#contracts/agent";
import { changes } from "#contracts/changes";
import { persona } from "#contracts/character";
import { facts } from "#contracts/facts";
import { items } from "#contracts/items";
import { review } from "#contracts/review";
import { scene } from "#contracts/scene";
import { sheet } from "#contracts/sheet";
import { time } from "#contracts/time";
import { readValues, values } from "#contracts/values";
import { formatWatchLine, initialWatchSchema, signals, watch, watchOutcomeSchema, watchRecordSchema, type WatchOutcome, type WatchRecord, type WatchSignal } from "#contracts/watch";

const BATCH_SIZE = 16;
const MAX_REVIEW_PER_CALL = 16;
const MAX_STAGED_BATCH_CHARS = 2_400;
const BASE_SCOPE_TARGETS = ["player", "you", "party", "all", "world", "scene", "global", "everyone"] as const;

const settings = z.strictObject({
  initial: z.array(initialWatchSchema).default([]).meta({ description: "Initial ongoing states present when play begins", grows: true }),
  autoReview: z.boolean().default(true).describe("Automatically review active states after each turn"),
  maxActive: z.int().min(1).max(100).default(40).describe("Maximum active narrative states; gameplay-managed conditions have separate lifetimes"),
}).refine(({ initial }) => new Set(initial.map((item, i) => initialId(i, item.id))).size === initial.length, "initial watch entries must have distinct ids");

const uses = {
  agents: every(agent), signals: every(signals), time: every(time), providers: every(values),
  sheet: every(sheet), items: every(items), scenes: every(scene), identities: every(persona),
};
const state = {
  items: keyed(watchRecordSchema), seededCount: z.int().min(0).default(0),
  turns: z.int().nonnegative().default(0), reviewCursor: z.int().min(0).default(0),
};
type C = Ctx<typeof uses, typeof state, typeof settings>;

// Per-step in-flight tracking keyed by the kernel's unique per-step AbortSignal (zero Step.changes pollution, zero cross-game sharing).
const dispatching = new WeakSet<AbortSignal>();
type CachedVerdict = { ev: WatchSignal; before?: string };
type Passage = {
  evidence?: ReviewInput; startup?: boolean; verified: number;
  touched: Set<string>; kept: Set<string>; resolved: Map<string, CachedVerdict>;
  pending: Map<string, WatchRecord>; ended: Map<string, WatchSignal>;
};
const passages = new WeakMap<AbortSignal, Passage>();

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const optStr = (v?: string) => (v && v.trim() ? v.trim() : undefined);
const normText = (v?: string) => v?.trim().replace(/\s+/g, " ") || undefined;
const dedupeKey = (r: { target: string; state: string; impact?: string; endWhen?: string; expiresAt?: WatchRecord["expiresAt"]; absentFrom?: readonly string[] }) =>
  canonicalJson({
    target: normText(r.target)?.toLowerCase(), state: normText(r.state), impact: normText(r.impact), endWhen: normText(r.endWhen),
    expiresAt: r.expiresAt ?? null, absentFrom: r.absentFrom?.length ? [...new Set(r.absentFrom.map((p) => p.trim()))].sort() : [],
  });
const autoVerified = (ctx: C) => ctx.settings.autoReview && ctx.use.agents.length > 0;

function assertNotDispatching(ctx: C): void {
  if (dispatching.has(ctx.signal)) throw fail("conflict", "Cannot modify watch records while signals@1/changed is dispatching");
}

function passageFor(ctx: C): Passage {
  const passage: Passage = passages.get(ctx.signal) ?? { verified: 0, touched: new Set(), kept: new Set(), resolved: new Map(), pending: new Map(), ended: new Map() };
  passages.set(ctx.signal, passage);
  return passage;
}

const clearVerdict = (passage: Passage, id: string) => { passage.kept.delete(id); passage.resolved.delete(id); };

async function notify(ctx: C, ev: WatchSignal): Promise<void> {
  if (ctx.use.signals.length === 0) return;
  dispatching.add(ctx.signal);
  try {
    for (const listener of ctx.use.signals) await listener.changed(ev);
  } finally {
    dispatching.delete(ctx.signal);
  }
}

const initialId = (index: number, raw?: string) => raw ?? `init-${index + 1}`;

async function records(ctx: C, settle = false, reviewing?: ReadonlyMap<string, WatchRecord>, startup = false) {
  const [count, map] = await Promise.all([ctx.state.get("seededCount"), ctx.state.get("items")]);
  const { initial } = ctx.settings;
  if (count < initial.length) {
    const now = settle ? await ctx.use.time[0]?.now(null) : undefined;
    const added: WatchRecord[] = [];
    for (const [offset, item] of initial.slice(count).entries()) {
      const id = initialId(count + offset, item.id);
      if (Object.hasOwn(map, id)) continue;
      if (item.expiresAt && "elapsed" in item.expiresAt && !ctx.use.time[0]) throw fail("invalid_input", "Clock-based deadline requires time@1");
      const record = { ...item, id, since: settle ? ctx.step.seq : 0, ...(now?.formatted ? { sinceTime: clipText(now.formatted, 120) } : {}) };
      map[id] = record;
      if (settle) {
        await ctx.state.put("items", id, record);
        if (!startup) added.push(record);
      }
    }
    if (settle) {
      await ctx.state.set("seededCount", initial.length);
      for (const r of added) { assertNotDispatching(ctx); await notify(ctx, { kind: "published", record: r }); }
    }
  }
  const timed = Object.values(map).filter(r => r.expiresAt);
  if (timed.length) {
    const due = await deadlineCheck(ctx);
    for (const r of timed) {
      // Only the verifier may see a due original with a proposed future deadline.
      const proposed = reviewing?.get(r.id);
      if (!due(r) || (proposed && !due(proposed))) continue;
      if (settle) await end(ctx, r, "expired");
      delete map[r.id];
    }
  }
  return map;
}

async function end(ctx: C, record: WatchRecord, kind: WatchOutcome, reason?: string): Promise<WatchSignal> {
  assertNotDispatching(ctx);
  const ev = { kind, record, ...(reason ? { reason } : {}) };
  await ctx.state.del("items", record.id);
  await notify(ctx, ev);
  passages.get(ctx.signal)?.ended.set(record.id, ev);
  return ev;
}

async function deadlineCheck(ctx: C) {
  const [turn, clock] = await Promise.all([ctx.state.get("turns"), ctx.use.time[0]?.now(null)]);
  return ({ expiresAt }: WatchRecord) => {
    if (!expiresAt) return false;
    if ("turn" in expiresAt) return turn >= expiresAt.turn;
    if (!clock) throw fail("invalid_input", "Clock-based deadline requires time@1");
    return clock.elapsed >= expiresAt.elapsed;
  };
}

async function readActive(ctx: C, settle = false, reviewing?: ReadonlyMap<string, WatchRecord>, startup = false) {
  return Object.values(await records(ctx, settle, reviewing, startup)).sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
}

/** Scope and evidence must use the same public snapshot, including after an item was consumed. */
async function snapshot(ctx: C) {
  const [values, hidden, names, scene, items] = await Promise.all([
    readValues(ctx.use.providers), Promise.all(ctx.use.sheet.map(s => s.hidden(null))),
    Promise.all(ctx.use.identities.map(p => p.name(null))), ctx.use.scenes[0]?.current(null), ctx.use.items[0]?.list(null),
  ]);
  for (const id of hidden.flat()) values.delete(id);
  return { values: Object.fromEntries(values), names, scene, items };
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>;

async function evidence(ctx: C, { values, names, scene, items }: Snapshot): Promise<Json> {
  const now = await ctx.use.time[0]?.now(null);
  const playerName = names.find(Boolean);
  return {
    ...(playerName && { playerName }),
    turn: await ctx.state.get("turns"),
    ...(now && { time: { day: now.day, part: now.part, days: now.days, elapsed: now.elapsed, formatted: now.formatted } }),
    values,
    ...(scene && { scene: { place: scene.place, placeName: scene.placeName ?? null, present: scene.present.map(p => p.name) } }),
    ...(items && { items: items.map(({ id, name, count, equipped }) => ({ id, name, count, equipped })) }),
  };
}

function playerScope(ctx: C, all: WatchRecord[], { values, names, scene, items }: Snapshot, extra: readonly string[] = []) {
  const targets = new Set([
    ...BASE_SCOPE_TARGETS, ...ctx.t("scope_targets").split(","), ...names, values.place, scene?.place, scene?.placeName,
    ...(items ?? []).flatMap(i => i.equipped ? [i.id, i.name] : []), ...extra,
  ].flatMap(t => typeof t === "string" ? [t.trim().toLowerCase()] : []));
  return all.filter(r => targets.has(r.target.trim().toLowerCase()));
}

const proposalPayload = ({ since, sinceTime, ...proposal }: WatchRecord) => proposal;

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

type ReviewInput = z.input<typeof watch.methods.review.input>;

async function applyCached(ctx: C, live: WatchRecord, { ev, before }: CachedVerdict): Promise<WatchSignal | undefined> {
  if (ev.kind === "published") return undefined;
  if (ev.kind !== "updated") return end(ctx, live, ev.kind, ev.reason);
  if (canonicalJson(live) !== before) return undefined;
  await ctx.state.put("items", live.id, ev.record);
  await notify(ctx, ev);
  return ev;
}

async function runReview(ctx: C, input: ReviewInput, passage?: Passage, stagedOnly = false) {
  if (input.auto && !ctx.settings.autoReview) return { checked: 0, changed: [] };
  assertNotDispatching(ctx);
  const staged = passage?.pending;
  const replayed: WatchSignal[] = [];
  if (passage?.resolved.size && !stagedOnly) {
    for (const [id, cached] of passage.resolved) {
      if (staged?.has(id)) continue;
      const live = await ctx.state.entry("items", id);
      const applied = live && !live.managed ? await applyCached(ctx, live, cached) : undefined;
      if (applied) replayed.push(applied);
    }
  }
  let all = (await readActive(ctx, true, staged)).filter(r => !r.managed && (
    staged?.has(r.id) || (!stagedOnly && !passage?.touched.has(r.id) && (!r.expiresAt || r.endWhen))
  ));
  if (!ctx.use.agents.length || !all.length) return { checked: replayed.length, changed: replayed };
  const current = input.scope ? await snapshot(ctx) : undefined;
  if (current) all = playerScope(ctx, all, current, input.extra);
  if (!all.length) return { checked: replayed.length, changed: replayed };

  // Always review staged model updates first, then rotate remaining records (prioritizing endWhen) with a persisted cursor.
  const stagedList = all.filter(r => staged?.has(r.id));
  let rest = all.filter(r => !staged?.has(r.id)).sort((a, b) => Number(!!b.endWhen) - Number(!!a.endWhen));
  const room = input.scope === "player" ? rest.length : MAX_REVIEW_PER_CALL - stagedList.length - (passages.get(ctx.signal)?.verified ?? 0);
  if (input.scope !== "player" && rest.length && room > 0) {
    const cursor = (await ctx.state.get("reviewCursor")) % rest.length;
    rest = [...rest.slice(cursor), ...rest.slice(0, cursor)];
    await ctx.state.set("reviewCursor", rest.length > room ? (cursor + room) % rest.length : 0);
  }

  const judged = await judgeRecords(ctx, input, [...stagedList, ...rest.slice(0, room)], staged, current);
  return { checked: replayed.length + judged.checked, changed: [...replayed, ...judged.changed] };
}

async function judgeRecords(ctx: C, input: ReviewInput, ordered: WatchRecord[], staged?: ReadonlyMap<string, WatchRecord>, current?: Snapshot) {
  const authoritativeState = input.state ?? await evidence(ctx, current ?? await snapshot(ctx));
  const clippedContext = clipText(input.context, MAX_CONTEXT);
  const clippedInput = input.input ? clipText(input.input, MAX_INPUT) : undefined;
  const changed: WatchSignal[] = [];

  for (const batch of buildReviewBatches(ordered, staged)) {
    const batchProposals = batch.flatMap((rec) => staged?.has(rec.id) ? [proposalPayload(staged.get(rec.id)!)] : []);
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
        question: clipText(ctx.t(hasProposal ? "review_update_question" : "review_question", {
          id: rec.id, target: clipText(rec.target, 60), state: clipText(rec.state, 160),
          impact: clipText(rec.impact ?? "-", hasProposal ? 100 : 120),
          endWhen: clipText(rec.endWhen ?? "-", hasProposal ? 100 : 140),
          since: clipText(rec.sinceTime ?? String(rec.since), 60),
        }), MAX_QUESTION),
        choices: ["keep", ...(hasProposal ? ["update"] : []), ...(!rec.expiresAt || rec.endWhen ? ["cleared", "completed"] : []), ...(!rec.expiresAt ? ["expired"] : [])],
      };
    });
    const verdicts = await ctx.use.agents[0]!.judge({
      role: ctx.t("review_role"),
      evidence: {
        state: batch.some(r => r.expiresAt || r.absentFrom) ? { current: authoritativeState, originals: batch.map(proposalPayload) } : authoritativeState,
        context: clippedContext,
        ...(batchInput ? { input: batchInput } : {}),
      },
      questions,
      purpose: "judge",
    });
    const byId = new Map(batch.map((record, i) => [record.id, { record, choices: questions[i]!.choices }]));
    for (const v of verdicts) {
      const entry = byId.get(v.id);
      if (!entry || !v.choice || v.choice === "keep" || !entry.choices.includes(v.choice)) continue;
      const { record } = entry;
      const live = await ctx.state.entry("items", record.id);
      const proposed = staged?.get(record.id);
      if (v.choice === "update" && proposed) {
        if (!live && passages.get(ctx.signal)?.ended.get(record.id)?.kind !== "expired") continue;
        await ctx.state.put("items", record.id, proposed);
        const ev: WatchSignal = { kind: "updated", record: proposed, ...(v.reason ? { reason: v.reason } : {}) };
        await notify(ctx, ev);
        changed.push(ev);
        continue;
      }
      const outcome = watchOutcomeSchema.safeParse(v.choice);
      if (live && outcome.success) changed.push(await end(ctx, live, outcome.data, v.reason));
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
      const existingMap = await records(ctx, true);
      const passage = passageFor(ctx);
      if (ctx.caller === "model" && !input.id && !input.newOccurrence && !input.managed) {
        const key = dedupeKey({ ...input, impact: optStr(input.impact), endWhen: optStr(input.endWhen), expiresAt: input.expiresAt ?? undefined });
        const dup = Object.values(existingMap).find((r) => !r.managed && dedupeKey(r) === key);
        if (dup) return dup;
      }
      const active = input.id ? existingMap[input.id] : undefined;
      const changesDeadline = input.expiresAt !== undefined;
      if (active && input.newOccurrence) throw fail("conflict", "A new occurrence cannot replace an active watch");
      // The bookkeeper plans against a pre-action snapshot. Live state wins if an earlier action rolled back.
      const ended = input.id && !active && !input.newOccurrence && ctx.caller === "model" ? passage.ended.get(input.id) : undefined;
      if (ended && (ended.kind !== "expired" || !changesDeadline || !(await deadlineCheck(ctx))(ended.record)))
        throw fail("not_found", "This watch ended before the edit. Use newOccurrence only for a distinct new event.");
      const existing = active ?? ended?.record;
      if (ctx.caller === "model" && (input.managed || existing?.managed)) throw fail("not_allowed", "This state is managed by gameplay");
      const base = existing && (passage.pending.get(existing.id) ?? existing);
      if (ctx.caller === "model" && existing && !same(existing.target, input.target)) throw fail("not_allowed", "Cannot retarget an existing ongoing state");
      // An already incurred gameplay effect must remain visible and curable even on a full board.
      if (!active && !input.managed && Object.values(existingMap).filter(r => !r.managed).length >= ctx.settings.maxActive) throw fail("conflict", `At most ${ctx.settings.maxActive} active watched states are allowed`);
      const id = input.id ?? ctx.id("watch", (candidate) => Object.hasOwn(existingMap, candidate));
      const impact = input.impact === undefined ? base?.impact : optStr(input.impact);
      const endWhen = input.endWhen === undefined ? base?.endWhen : optStr(input.endWhen);
      const managed = input.managed || existing?.managed;
      const expiresAt = managed ? undefined : changesDeadline ? input.expiresAt : base?.expiresAt;
      const absentFrom = input.absentFrom ?? base?.absentFrom;
      const now = existing ? undefined : await ctx.use.time[0]?.now(null);
      const sinceTime = existing?.sinceTime ?? (now?.formatted && clipText(now.formatted, 120));
      const record: WatchRecord = {
        id, target: existing && ctx.caller === "model" ? existing.target : input.target, state: input.state,
        ...(impact && { impact }), ...(endWhen && { endWhen }), ...(expiresAt && { expiresAt }),
        ...(absentFrom?.length && { absentFrom }), since: existing?.since ?? ctx.step.seq, ...(sinceTime && { sinceTime }),
      };
      if (expiresAt && (await deadlineCheck(ctx))(record)) throw fail("invalid_input", "Deadline must be in the future");
      if (managed) record.managed = true;
      if (existing && canonicalJson(existing) === canonicalJson(record)) {
        passage.pending.delete(id);
        return existing;
      }
      if (ctx.caller === "model" && existing && autoVerified(ctx)) {
        if (`[proposed_updates]\n${JSON.stringify([proposalPayload(record)])}`.length > MAX_INPUT)
          throw fail("invalid_input", "Proposed ongoing state update is too large to review safely");
        if (!passage.pending.has(id) && passage.pending.size + passage.verified >= MAX_REVIEW_PER_CALL)
          throw fail("conflict", `At most ${MAX_REVIEW_PER_CALL} ongoing state updates can be verified per turn`);
        // A skip may come before or after this proposal, followed immediately by a check.
        if (passage.evidence && changesDeadline && existing.expiresAt && "elapsed" in existing.expiresAt) {
          const { changed } = await judgeRecords(ctx, passage.evidence, [existing], new Map([[id, record]]));
          if (changed[0]?.kind === "updated") passage.ended.delete(id);
          passage.verified++;
          passage.pending.delete(id);
          clearVerdict(passage, id);
          // A later tool can still satisfy an independent endWhen, even after an extension.
          if (changed.length && !record.endWhen) passage.touched.add(id);
          return changed[0]?.record ?? existing;
        }
        passage.pending.set(id, record);
        clearVerdict(passage, id);
        return record;
      }
      await ctx.state.put("items", id, record);
      await notify(ctx, { kind: existing ? "updated" : "published", record });
      passage.ended.delete(id);
      passage.pending.delete(id);
      clearVerdict(passage, id);
      passage.touched.add(id);
      return record;
    },

    async resolve({ id, outcome, reason }, ctx) {
      if (ctx.caller === "model" && autoVerified(ctx)) throw fail("not_allowed", "Ongoing states are verified automatically after the turn");
      assertNotDispatching(ctx);
      const existing = (await records(ctx, true))[id];
      if (!existing) throw fail("not_found", `No active watch "${id}"`);
      if (existing.managed && ctx.caller === "model") throw fail("not_allowed", "This state is managed by gameplay");
      await end(ctx, existing, outcome, reason);
      return existing;
    },

    async list({ target, scope, extra }, ctx) {
      const all = await readActive(ctx);
      if (scope === "player" && all.length) return playerScope(ctx, all, await snapshot(ctx), extra);
      return target ? all.filter((r) => same(r.target, target)) : all;
    },

    review: (input, ctx) => runReview(ctx, input),
    autoReview: (_, ctx) => Promise.resolve(autoVerified(ctx)),
    async verifyAbsence({ target, place }, ctx) {
      assertNotDispatching(ctx);
      const blocking = (await readActive(ctx, true)).filter((w) => w.target === target && w.absentFrom?.includes(place));
      if (!blocking.length) return true;
      const passage = passageFor(ctx);
      if (!autoVerified(ctx) || !passage.evidence || passage.startup) return false;
      const unblocks = (ev: WatchSignal) => ev.kind !== "published" && (ev.kind !== "updated" || !ev.record.absentFrom?.includes(place));
      const canUnblock = (w: WatchRecord) => {
        if (w.managed || passage.kept.has(w.id)) return false;
        const cached = passage.resolved.get(w.id);
        if (cached) return unblocks(cached.ev);
        const proposed = passage.pending.get(w.id);
        return Boolean(proposed && !proposed.absentFrom?.includes(place)) || !w.expiresAt || Boolean(w.endWhen);
      };
      if (!blocking.every(canUnblock)) return false;
      const unjudged = blocking.filter((w) => !passage.resolved.has(w.id));
      const extra = unjudged.filter((w) => !passage.pending.has(w.id)).length;
      if (extra > MAX_REVIEW_PER_CALL - passage.pending.size - passage.verified) return false;
      let unblocked = 0;
      for (const w of blocking) {
        const cached = passage.resolved.get(w.id);
        if (cached && await applyCached(ctx, w, cached)) unblocked++;
      }
      if (unjudged.length) {
        const beforeById = new Map(unjudged.map((w) => [w.id, canonicalJson(w)]));
        const { changed } = await judgeRecords(ctx, passage.evidence, unjudged, passage.pending);
        passage.verified += unjudged.length;
        const changedIds = new Set<string>();
        for (const ev of changed) {
          if (ev.kind === "published") continue;
          const id = ev.record.id;
          changedIds.add(id);
          passage.resolved.set(id, { ev, ...(ev.kind === "updated" ? { before: beforeById.get(id) } : {}) });
          passage.pending.delete(id);
          passage.touched.add(id);
          if (unblocks(ev)) unblocked++;
        }
        for (const w of unjudged) {
          if (changedIds.has(w.id)) continue;
          passage.pending.delete(w.id);
          passage.kept.add(w.id);
          passage.touched.add(w.id);
        }
      }
      return unblocked === blocking.length;
    },
  })
  .provide(changes, { async changed({ id }, ctx) { if (id === "elapsed" && ctx.use.time[0]) await records(ctx, true); return null; } })
  .provide(review, { async review(payload, ctx) { Object.assign(passageFor(ctx), { evidence: passageEvidence(payload), startup: isStartNews(payload.news) }); return null; } })
  .provide(after, {
    async after(payload, ctx) {
      const passage = passageFor(ctx);
      const input = passage.evidence ?? passageEvidence(payload);
      if (payload.news.startsWith("[player]") || payload.news.startsWith("[gm]")) await ctx.state.set("turns", (await ctx.state.get("turns")) + 1);
      try {
        const startup = isStartNews(payload.news);
        if (autoVerified(ctx) && input.context && (!startup || passage.pending.size))
          await runReview(ctx, input, passage, startup);
        else await records(ctx, true, undefined, startup);
        return null;
      } finally {
        passages.delete(ctx.signal);
        if (passage.pending.size) await records(ctx, true);
      }
    },
  })
  .provide(facts, {
    async tell({ news }, ctx) {
      const active = await readActive(ctx, true, undefined, isStartNews(news));
      return Object.fromEntries(active.map((r) => [`watch/${r.id}`, ctx.t("fact_line", { line: formatWatchLine(r) })]));
    },
    async check(_, ctx) {
      const active = await readActive(ctx);
      const auto = autoVerified(ctx);
      const [turn, clock] = await Promise.all([ctx.state.get("turns"), ctx.use.time[0]?.now(null)]);
      const current = [
        clock ? ctx.t("clock", { turn, next: turn + 1, elapsed: clock.elapsed, parts: clock.parts.length }) : ctx.t("clock_turns_only", { turn, next: turn + 1 }),
        ...(active.length ? [ctx.t(auto ? "active_list_auto" : "active_list")] : []),
        ...active.map(r => `- ${formatWatchLine(r)}`),
      ].join("\n");
      return { rules: ctx.t(auto ? "check_rules_auto" : "check_rules"), current };
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const active = await readActive(ctx);
      const rows: { name: Text; value: Text }[] = [];
      for (const { target, state, impact, endWhen, expiresAt, absentFrom } of active) {
        const key = impact && endWhen ? "row_both" : impact ? "row_impact" : "row_end";
        rows.push({ name: target === "player" ? { key: "target_player" } : target, value: impact || endWhen ? { key, values: { state, impact: impact ?? "", endWhen: endWhen ?? "" } } : state });
        if (expiresAt) rows.push({ name: { key: "turn" in expiresAt ? "until_turn" : "until_part" }, value: String("turn" in expiresAt ? expiresAt.turn : expiresAt.elapsed) });
        if (absentFrom) rows.push({ name: { key: "absent_from" }, value: absentFrom.join(", ") });
      }
      const title = { key: "panel_title", values: { count: active.length } };
      return Array.from({ length: Math.ceil(rows.length / 100) }, (_, i) => ({
        place: "panel" as const, block: { type: "card" as const, title, rows: rows.slice(100 * i, 100 * i + 100) },
      }));
    },
  });
