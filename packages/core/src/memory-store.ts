/** In-memory GameStore and silent DecisionModel shared by tests and example runs. */
import {
  StaleGameError,
  type DecisionModel,
  type GameStore,
  type LogEntry,
} from "./types.js";

const cloneEntries = (entries: readonly LogEntry[]): LogEntry[] =>
  structuredClone(entries) as LogEntry[];

/** In-memory GameStore with atomic revision checks; revisions are never reused. */
export function memoryStore(): GameStore {
  const logs = new Map<string, { revision: string; entries: LogEntry[] }>();
  let rev = 0;
  return {
    async read(game) {
      const r = logs.get(game);
      return r
        ? { revision: r.revision, entries: cloneEntries(r.entries) }
        : { revision: "0", entries: [] };
    },
    async append(game, revision, added) {
      const cur = logs.get(game) ?? { revision: "0", entries: [] };
      if (cur.revision !== revision) throw new StaleGameError();
      const start = (cur.entries.at(-1)?.seq ?? 0) + 1;
      for (let i = 0; i < added.length; i++) {
        if (added[i]!.seq !== start + i)
          throw new Error(
            `Invalid log sequence: expected ${start + i}, got ${added[i]!.seq}`,
          );
      }
      const next = String(++rev);
      logs.set(game, {
        revision: next,
        entries: [...cur.entries, ...cloneEntries(added)],
      });
      return next;
    },
    async truncate(game, revision, seq) {
      const cur = logs.get(game) ?? { revision: "0", entries: [] };
      if (cur.revision !== revision) throw new StaleGameError();
      const next = String(++rev);
      logs.set(game, {
        revision: next,
        entries: cur.entries.filter((e) => e.seq <= seq),
      });
      return next;
    },
  };
}

/** DecisionModel that cleanly answers "no" to every question for runs not exercising the judge. */
export const silentJudge: DecisionModel = {
  async decide(req) {
    return {
      answers: Object.fromEntries(
        Object.entries(req.questions).map(([k, q]) => [
          k,
          q.kind === "boolean"
            ? { kind: "boolean" as const, probability: 0.01 }
            : { kind: "choice" as const, choice: "none" },
        ]),
      ),
    };
  },
};
