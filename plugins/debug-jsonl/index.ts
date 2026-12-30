import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { debug, definePlugin, type Json } from "#kernel";

const DAY_MS = 86_400_000, SAFE_ID = /^[\w.-]{1,64}$/, SAFE_SEG = /^[\w.:@-]{1,120}$/, SAFE_GAME = /^[^\r\n\0/\\]{1,120}$/;
const int = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
const sharePct = (cached: number, input: number) => (input > 0 ? Math.round((Math.min(cached, input) / input) * 1000) / 10 : 0);
const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Json>) : undefined);
const safePurpose = (v: unknown) => (typeof v === "string" && v.trim() ? (SAFE_ID.test(v.trim()) ? v.trim() : "[custom]") : "default");
const isSafeModel = (v: string): boolean => {
  if (v === "demo") return true;
  const parts = v.split("/");
  if (parts.length < 2 || !SAFE_ID.test(parts[0]!) || parts[0] === "." || parts[0] === "..") return false;
  return parts.slice(1).every((s) => SAFE_SEG.test(s) && s !== "." && s !== ".." && !/^[A-Za-z]:/.test(s));
};
const safeModel = (v: unknown, plugin?: unknown) => (typeof v === "string" && v ? (isSafeModel(v) ? v : "[model]") : plugin === "official.model-demo" ? "demo" : "");
const safePriceModel = (v: unknown, shown: string) =>
  typeof v === "string" && v.length > 0 && v.length <= 240 && !/[\r\n\0]/.test(v) && v !== shown && v !== "[model]" ? v : undefined;
const safeError = (v: unknown) => (typeof v === "string" && SAFE_ID.test(v) ? v : "unavailable");
const MAX_DETAIL_MSGS = 12, MAX_MSG_CHARS = 2000, MAX_OUT_CHARS = 4000, MAX_TOOLS = 32;
const PUBLIC_PURPOSES = new Set(["narrate", "suggest", "compact"]);
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "***"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***"],
  [/:\/\/[^/\s:@]+:[^/\s@]+@/g, "://***:***@"],
  [/\b(?:sk-[\w-]{12,}|AIza[\w-]{20,}|gh[opsu]_\w{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16})\b/g, "***"],
  [/(?:\/(?:home|Users)\/[\w.-]+|\/tmp\/covel-[\w.-]+|[A-Za-z]:\\Users\\[\w.-]+)(?:[\\/][^\s"'`)\]]*)*/g, "[path]"],
];

function redactText(raw: string, max: number, scrub?: (s: string) => string): string {
  let out = scrub ? scrub(raw) : raw;
  for (const [re, repl] of SECRET_PATTERNS) out = out.replace(re, repl);
  return out.length > max ? `${out.slice(0, max - 3)}...` : out;
}

export const debugRetentionSchema = z.strictObject({ days: z.int().min(1).max(365), maxRecords: z.int().min(10).max(5000) });
export type DebugRetention = z.infer<typeof debugRetentionSchema>;
export type CostFn = (model: string, usage: { input: number; cached: number; cacheWrite?: number; output: number }) => number | undefined;
type RawDebugCall = z.output<typeof debug.methods.record.input>;
export type DebugCallDetail = { messages?: { role: string; text: string }[]; tools?: string[]; reasoning?: string; output?: string };
export type ModelCallSummary = { id: number; time: string; game: string; step: number; purpose: string; model: string; ok: boolean; error?: string; input: number; cached: number; cacheWrite?: number; output: number; cacheShare: number; cacheReported?: boolean; ms: number; cost?: number; detail?: DebugCallDetail };
type StoredCall = ModelCallSummary & { priceModel?: string; unreported?: true };
export type DebugReport = { calls: ModelCallSummary[]; games: string[]; retention: DebugRetention; file: boolean; totals: { calls: number; failed: number; input: number; cached: number; cacheWrite?: number; output: number; cacheShare: number; ms: number; reportedCalls: number; pricedCalls: number; cost?: number } };
export type DebugStore = { record(call: RawDebugCall): void; report(options?: { game?: string; costOf?: CostFn; includeDetail?: boolean; summaryOnly?: boolean; scrub?: (text: string) => string }): DebugReport; getRetention(): DebugRetention; setRetention(next: DebugRetention): DebugRetention; clear(game?: string): void };

function extractDetail(purpose: string, rawIn: Record<string, Json> | undefined, val: Record<string, Json> | undefined): DebugCallDetail | undefined {
  const safeBody = PUBLIC_PURPOSES.has(purpose), detail: DebugCallDetail = {};
  if (Array.isArray(rawIn?.messages)) {
    const rawMsgs = rawIn.messages.map(obj).filter((m): m is Record<string, Json> => Boolean(m && typeof m.role === "string" && typeof m.text === "string"));
    const kept = rawMsgs.length > MAX_DETAIL_MSGS ? [rawMsgs[0]!, ...rawMsgs.slice(-(MAX_DETAIL_MSGS - 1))] : rawMsgs;
    const messages = kept.map((m) => {
      const role = SAFE_ID.test(m.role as string) ? (m.role as string) : "message", rawText = m.text as string;
      if (role === "system") return { role, text: `[system prompt redacted, ${rawText.length} chars]` };
      if (!safeBody) return { role, text: `[${purpose} context redacted, ${rawText.length} chars]` };
      const cut = rawText.search(/\n\n\[(?:facts|ruling)\]\n/);
      return { role, text: redactText(cut >= 0 ? `${rawText.slice(0, cut)}\n\n[facts redacted]` : rawText, MAX_MSG_CHARS) };
    });
    if (messages.length) detail.messages = messages;
  }
  const namesOf = (arr: unknown) => (Array.isArray(arr) ? arr.map((t) => obj(t)?.name).filter((n): n is string => typeof n === "string" && n.length > 0).slice(0, MAX_TOOLS) : []);
  const tools = namesOf(rawIn?.tools).map((n) => redactText(n, 120));
  if (tools.length) detail.tools = tools;
  if (safeBody && typeof val?.reasoning === "string" && val.reasoning.trim()) detail.reasoning = redactText(val.reasoning, MAX_OUT_CHARS);
  if (val) {
    if (!safeBody) { const called = namesOf(val.toolCalls); if (called.length) detail.output = `Tools: ${called.join(", ")}`; }
    else if (typeof val.text === "string" && val.text.trim()) detail.output = redactText(val.text, MAX_OUT_CHARS);
  }
  return Object.keys(detail).length ? detail : undefined;
}

const scrubDetail = (d: DebugCallDetail, scrub?: (text: string) => string): DebugCallDetail => ({
  ...(d.messages && { messages: d.messages.map((m) => ({ role: m.role, text: redactText(m.text, MAX_MSG_CHARS, scrub) })) }),
  ...(d.tools && { tools: d.tools.map((t) => redactText(t, 120, scrub)) }),
  ...(d.reasoning && { reasoning: redactText(d.reasoning, MAX_OUT_CHARS, scrub) }),
  ...(d.output && { output: redactText(d.output, MAX_OUT_CHARS, scrub) }),
});

const buildSummary = (id: unknown, time: unknown, game: unknown, step: unknown, purpose: unknown, model: unknown, ok: unknown, error: unknown, rawIn: unknown, rawCached: unknown, rawOut: unknown, ms: unknown, plugin?: unknown, priceModel?: unknown, detail?: DebugCallDetail, unreported?: boolean, rawCacheWrite?: unknown, rawCacheReported?: unknown): StoredCall | null => {
  if (typeof time !== "string" || !Number.isFinite(Date.parse(time)) || typeof game !== "string" || !SAFE_GAME.test(game) || typeof ok !== "boolean") return null;
  const input = int(rawIn), cached = Math.min(input, int(rawCached)), cacheWrite = Math.min(Math.max(0, input - cached), int(rawCacheWrite)), output = int(rawOut);
  const shown = safeModel(model, plugin), pm = safePriceModel(priceModel ?? model, shown);
  const cacheReported = typeof rawCacheReported === "boolean" ? rawCacheReported : undefined;
  return { id: int(id), time, game, step: int(step), purpose: safePurpose(purpose), model: shown, ...(pm ? { priceModel: pm } : {}), ...(unreported ? { unreported: true as const } : {}), ok, ...(!ok ? { error: safeError(error) } : {}), input, cached, ...(cacheWrite > 0 ? { cacheWrite } : {}), output, cacheShare: sharePct(cached, input), ...(cacheReported !== undefined ? { cacheReported } : {}), ms: int(Math.round(Number(ms))), ...(detail ? { detail } : {}) };
};

const validateSummary = (raw: unknown) => {
  const r = obj(raw);
  return r ? buildSummary(r.id, r.time, r.game, r.step, r.purpose, r.model, r.ok, r.error, r.input, r.cached, r.output, r.ms, undefined, r.priceModel, undefined, r.unreported === true, r.cacheWrite, r.cacheReported) : null;
};

function summarize(raw: unknown): StoredCall | null {
  const call = obj(raw);
  if (!call || typeof call.name !== "string") return null;
  const res = obj(call.result), ok = res?.ok === true;
  const isDecision = call.name === "decision@1/decide";
  const isModel = isDecision || call.name === "model@1/text";
  const hook = call.name === "kernel@1/useTool" ? "tool" : /^(review|after)@1\//.exec(call.name)?.[1];
  if (!isModel && (ok || !hook)) return null;
  const rawIn = obj(call.input), val = ok ? obj(res?.value) : undefined, usage = obj(val?.usage), err = !ok ? obj(res?.error) : undefined;
  const purpose = hook ?? safePurpose(rawIn?.purpose ?? (isDecision ? "decision" : undefined));
  const modelVal = isModel ? val?.model : (typeof call.plugin === "string" ? call.plugin : "");
  const detail = isModel ? extractDetail(purpose, rawIn, val) : (typeof call.plugin === "string" ? { output: `${call.name} (${call.plugin})` } : undefined);
  const unreported = ok && (!usage || usage.reported === false || typeof usage.input !== "number" || typeof usage.output !== "number");
  return buildSummary(call.id, call.time, call.game, call.step, purpose, modelVal, ok, err?.code, usage?.input, usage?.cached, usage?.output, call.ms, call.plugin, isModel ? val?.model : undefined, detail, unreported, usage?.cacheWrite, usage?.cacheReported);
}

/** Keeps bounded, key-free model-call metrics with atomic persisted retention, isolated from optional raw JSONL traces. */
export function createDebugStore(options: { path?: string; tracePath?: string; retention?: Partial<DebugRetention>; now?: () => number; rename?: typeof renameSync } = {}): DebugStore {
  const { path, tracePath, now = Date.now, rename = renameSync } = options;
  let retention = debugRetentionSchema.parse({ days: options.retention?.days ?? 7, maxRecords: options.retention?.maxRecords ?? 500 });
  let records: StoredCall[] = [];

  const pruneList = (items: StoredCall[], ret: DebugRetention) => {
    const cutoff = now() - ret.days * DAY_MS;
    const fresh = items.filter((r) => { const t = Date.parse(r.time); return Number.isFinite(t) && t >= cutoff; });
    return fresh.length > ret.maxRecords ? fresh.slice(-ret.maxRecords) : fresh;
  };
  const persist = (nextRet: DebugRetention, nextRecs: StoredCall[]) => {
    if (!path) return;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    const stripped = nextRecs.map(({ detail: _d, ...rest }) => rest);
    try { writeFileSync(tmp, `${JSON.stringify({ version: 1, retention: nextRet, calls: stripped })}\n`, { mode: 0o600 }); rename(tmp, path); }
    catch (error) { try { unlinkSync(tmp); } catch {} throw error; }
  };

  if (tracePath) mkdirSync(dirname(tracePath), { recursive: true });
  if (path) {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const rawText = readFileSync(path, "utf8");
      let loaded = false;
      try {
        const parsed = obj(JSON.parse(rawText));
        if (parsed?.version === 1 && Array.isArray(parsed.calls)) {
          const parsedRet = debugRetentionSchema.safeParse(parsed.retention);
          if (!options.retention && parsedRet.success) retention = parsedRet.data;
          for (const entry of parsed.calls) { const item = validateSummary(entry); if (item) records.push(item); }
          loaded = true;
        }
      } catch {}
      if (!loaded) for (const line of rawText.split("\n")) if (line.trim()) try { const item = summarize(JSON.parse(line)); if (item) records.push(item); } catch {}
      const before = records.length;
      records = pruneList(records, retention);
      if (!loaded || records.length !== before) persist(retention, records);
    }
  }

  return {
    record(call) {
      if (tracePath) appendFileSync(tracePath, `${JSON.stringify(call)}\n`);
      const item = summarize(call);
      if (!item) return;
      const next = pruneList([...records, item], retention);
      persist(retention, next);
      records = next;
    },
    report({ game, costOf, includeDetail, summaryOnly, scrub } = {}) {
      const next = pruneList(records, retention);
      if (next.length !== records.length) {
        persist(retention, next);
        records = next;
      }
      const games: string[] = [];
      for (let i = records.length - 1; i >= 0; i--) if (!games.includes(records[i]!.game)) games.push(records[i]!.game);
      let failed = 0, input = 0, cached = 0, cacheWrite = 0, output = 0, ms = 0, costSum = 0, priced = 0, reportedCalls = 0;
      const filtered = (game ? records.filter((r) => r.game === game) : records).slice().reverse();
      const calls: ModelCallSummary[] = [];
      for (const r of filtered) {
        const { priceModel, detail, unreported, ...pub } = r;
        if (!pub.ok) failed++;
        else if (!unreported) reportedCalls++;
        if (!unreported) { input += pub.input; cached += pub.cached; cacheWrite += pub.cacheWrite ?? 0; output += pub.output; }
        ms += pub.ms;
        const priceTarget = priceModel ?? (pub.model && pub.model !== "[model]" ? pub.model : "");
        const cost = pub.ok && !unreported && priceTarget && costOf
          ? costOf(priceTarget, { input: pub.input, cached: pub.cached, ...(pub.cacheWrite ? { cacheWrite: pub.cacheWrite } : {}), output: pub.output })
          : undefined;
        if (cost !== undefined) (costSum += cost, priced++);
        if (!summaryOnly) {
          calls.push({
            ...pub,
            ...(cost !== undefined ? { cost } : {}),
            ...(includeDetail && detail ? { detail: scrubDetail(detail, scrub) } : {}),
          });
        }
      }
      return { calls, games, retention: { ...retention }, file: Boolean(path || tracePath), totals: { calls: filtered.length, failed, input, cached, ...(cacheWrite > 0 ? { cacheWrite } : {}), output, cacheShare: sharePct(cached, input), ms, reportedCalls, pricedCalls: priced, ...(priced > 0 ? { cost: costSum } : {}) } };
    },
    getRetention: () => ({ ...retention }),
    setRetention(next) {
      const nextRet = debugRetentionSchema.parse(next);
      // Enforce the current expiry rule before applying a looser policy so expired records are never resurrected.
      const nextRecs = pruneList(pruneList(records, retention), nextRet);
      persist(nextRet, nextRecs);
      retention = nextRet; records = nextRecs;
      return { ...retention };
    },
    clear(game) {
      const live = pruneList(records, retention);
      const nextRecs = game ? live.filter((r) => r.game !== game) : [];
      persist(retention, nextRecs);
      records = nextRecs;
    },
  };
}

/** Host plugin wiring `debug@1/record` into a `DebugStore`. */
export const debugPlugin = (store: DebugStore) =>
  definePlugin({ id: "official.debug-jsonl", scope: "host" }).provide(debug, { async record(call) { store.record(call); return null; } });

/** Writes every call to a raw JSONL trace file, one per line. */
export const debugJsonl = (path: string) => debugPlugin(createDebugStore({ tracePath: path }));
