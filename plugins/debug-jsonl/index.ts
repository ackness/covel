import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { debug, definePlugin, type Json } from "#kernel";

const DAY_MS = 86_400_000;
const int = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
const sharePct = (cached: number, input: number) => (input > 0 ? Math.round((Math.min(cached, input) / input) * 1000) / 10 : 0);
const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Json>) : undefined);

export const debugRetentionSchema = z.strictObject({ days: z.int().min(1).max(365), maxRecords: z.int().min(10).max(5000) });
export type DebugRetention = z.infer<typeof debugRetentionSchema>;
export type CostFn = (model: string, usage: { input: number; cached: number; output: number }) => number | undefined;
type RawDebugCall = z.output<typeof debug.methods.record.input>;

export type ModelCallSummary = {
  id: number; time: string; game: string; step: number; purpose: string; model: string;
  ok: boolean; error?: string; input: number; cached: number; output: number; cacheShare: number; ms: number; cost?: number;
};
export type DebugReport = {
  calls: ModelCallSummary[]; games: string[]; retention: DebugRetention; file: boolean;
  totals: { calls: number; failed: number; input: number; cached: number; output: number; cacheShare: number; ms: number; cost?: number };
};
export type DebugStore = {
  record(call: RawDebugCall): void;
  report(options?: { game?: string; costOf?: CostFn }): DebugReport;
  getRetention(): DebugRetention;
  setRetention(next: DebugRetention): DebugRetention;
  clear(game?: string): void;
};

function summarize(call: RawDebugCall): ModelCallSummary | null {
  if (!call.name.startsWith("model@1/")) return null;
  const rawIn = obj(call.input), res = obj(call.result), ok = res?.ok === true;
  const val = ok ? obj(res?.value) : undefined, usage = obj(val?.usage), err = !ok ? obj(res?.error) : undefined;
  const purpose = typeof rawIn?.purpose === "string" && rawIn.purpose.trim() ? rawIn.purpose.trim().slice(0, 64) : "default";
  const input = int(usage?.input), cached = Math.min(input, int(usage?.cached)), output = int(usage?.output);
  const model = typeof val?.model === "string" ? val.model.slice(0, 200) : call.plugin === "official.model-demo" ? "demo" : "";
  const error = !ok ? (typeof err?.code === "string" ? err.code.slice(0, 64) : "unavailable") : undefined;
  return {
    id: call.id, time: call.time, game: call.game, step: call.step, purpose, model, ok, ...(error ? { error } : {}),
    input, cached, output, cacheShare: sharePct(cached, input), ms: int(Math.round(call.ms)),
  };
}

/** Keeps bounded, key-free model-call metrics with retention pruning, and optionally mirrors every call to JSONL. */
export function createDebugStore(options: { path?: string; retention?: Partial<DebugRetention>; now?: () => number } = {}): DebugStore {
  const { path, now = Date.now } = options;
  let retention = debugRetentionSchema.parse({ days: options.retention?.days ?? 7, maxRecords: options.retention?.maxRecords ?? 500 });
  let records: ModelCallSummary[] = [];

  const keepTime = (time: string) => { const t = Date.parse(time); return Number.isFinite(t) && t >= now() - retention.days * DAY_MS; };
  const prune = () => {
    records = records.filter((r) => keepTime(r.time));
    if (records.length > retention.maxRecords) records = records.slice(-retention.maxRecords);
  };
  const rewriteFile = (keep: (entry: RawDebugCall) => boolean) => {
    if (!path || !existsSync(path)) return;
    const kept: string[] = [];
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try { if (keep(JSON.parse(line) as RawDebugCall)) kept.push(line); } catch {}
    }
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    try {
      writeFileSync(tmp, kept.length ? `${kept.join("\n")}\n` : "", { mode: 0o600 });
      renameSync(tmp, path);
    } catch (error) {
      try { unlinkSync(tmp); } catch {}
      throw error;
    }
  };

  if (path) {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try { const item = summarize(JSON.parse(line) as RawDebugCall); if (item) records.push(item); } catch {}
      }
      prune();
    }
  }

  return {
    record(call) {
      if (path) appendFileSync(path, `${JSON.stringify(call)}\n`);
      const item = summarize(call);
      if (item) (records.push(item), prune());
    },
    report({ game, costOf } = {}) {
      prune();
      const games: string[] = [];
      for (let i = records.length - 1; i >= 0; i--) if (!games.includes(records[i]!.game)) games.push(records[i]!.game);
      let failed = 0, input = 0, cached = 0, output = 0, ms = 0, costSum = 0, priced = 0;
      const calls = (game ? records.filter((r) => r.game === game) : records).slice().reverse().map((r) => {
        if (!r.ok) failed++;
        input += r.input; cached += r.cached; output += r.output; ms += r.ms;
        const cost = r.ok && r.model && costOf ? costOf(r.model, { input: r.input, cached: r.cached, output: r.output }) : undefined;
        if (cost !== undefined) (costSum += cost, priced++);
        return cost !== undefined ? { ...r, cost } : { ...r };
      });
      return {
        calls, games, retention: { ...retention }, file: Boolean(path),
        totals: { calls: calls.length, failed, input, cached, output, cacheShare: sharePct(cached, input), ms, ...(priced > 0 ? { cost: costSum } : {}) },
      };
    },
    getRetention: () => ({ ...retention }),
    setRetention(next) {
      retention = debugRetentionSchema.parse(next);
      prune();
      rewriteFile((entry) => keepTime(entry.time));
      return { ...retention };
    },
    clear(game) {
      records = game ? records.filter((r) => r.game !== game) : [];
      rewriteFile((entry) => Boolean(game) && entry.game !== game);
    },
  };
}

/** Host plugin wiring `debug@1/record` into a `DebugStore`. */
export const debugPlugin = (store: DebugStore) =>
  definePlugin({ id: "official.debug-jsonl", scope: "host" }).provide(debug, { async record(call) { store.record(call); return null; } });

/** Writes every call to a file, one per line. It holds the whole story, so only use it to look for problems. */
export const debugJsonl = (path: string) => debugPlugin(createDebugStore({ path }));
