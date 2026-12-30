import { createInterface } from "node:readline";
import { fail, toFailure, type Game, type Json } from "#kernel";
import { saidIn } from "./program.ts";
import {
  assertValidViewer,
  buildScreenSnapshot,
  defaultCallInput,
  latestSeen,
  plainFailure,
  renderShows,
  renderViews,
  requireValidTail,
  runTrackedCall,
  runTrackedResume,
  type NarrationPhase,
  type PlainFailure,
  type Program,
} from "./session.ts";
import { type RenderedView } from "./terminal.ts";

const MAX_STDIO_LINE_BYTES = 1024 * 1024;

type StdioRequest = {
  id?: string | number;
  v?: number;
  op: "screen" | "view" | "inspect" | "call" | "resume" | "steps" | "stop";
  name?: string;
  input?: Json;
  request?: string;
  seen?: number;
  actor?: string;
  viewer?: string;
  language?: string;
  tail?: number;
  all?: boolean;
  withViews?: boolean;
};

/**
 * Runs the standardized NDJSON v1 protocol over stdin/stdout so external terminal
 * renderers, TUIs, agents, and tests can consume player-visible JSON projections
 * and submit actions without sharing raw internal state or credentials.
 */
export async function runStdio(game: Game, program: Program, defaultLanguage: string): Promise<void> {
  const send = (payload: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };
  type QueuedItem = { op: StdioRequest["op"]; actor: string; request?: string; cancelled: boolean };
  const queued = new Set<QueuedItem>();
  let chain = Promise.resolve();
  let activePhase: NarrationPhase | null = null;
  const enqueue = (item: QueuedItem, task: () => Promise<void>) => {
    queued.add(item);
    chain = chain.then(task, task);
  };

  async function handleQueued(req: StdioRequest, withId: Record<string, unknown>, item: QueuedItem): Promise<void> {
    queued.delete(item);
    if (item.cancelled && (req.op === "call" || req.op === "resume")) {
      send({ ...withId, type: "result", ok: false, error: plainFailure(fail("cancelled", "Stopped", { retryable: true })), seen: latestSeen(game) });
      return;
    }
    const lang = req.language ?? defaultLanguage;
    const viewer = req.viewer ?? "local";
    try {
      if (req.op === "screen") {
        const tail = requireValidTail(req.tail);
        const snapshot = await buildScreenSnapshot(game, program, { language: lang, viewer, tail, phase: activePhase });
        send({ ...withId, type: "result", ok: true, ...snapshot });
        return;
      }
      if (req.op === "view") {
        assertValidViewer(viewer);
        const views = await renderViews(game, lang, viewer);
        send({ ...withId, type: "result", ok: true, views, seen: latestSeen(game) });
        return;
      }
      if (req.op === "inspect") {
        if (!req.name && "method" in req) {
          send({ ...withId, type: "result", ok: false, error: plainFailure(fail("invalid_input", 'Use "name" (not "method") to filter inspect')), seen: latestSeen(game) });
          return;
        }
        const all = game.methods();
        const methods = req.name ? all.filter((m) => m.name === req.name) : all;
        send({ ...withId, type: "result", ok: true, methods, seen: latestSeen(game) });
        return;
      }
      if (req.op === "steps") {
        const tail = requireValidTail(req.tail);
        const source = req.all ? game.allSteps() : game.steps();
        const slice = tail === undefined ? source : tail === 0 ? [] : source.slice(-tail);
        const steps = slice.map((s) => {
          const said = saidIn(s);
          return {
            seq: s.seq,
            parent: s.parent,
            time: s.time,
            ...(said ? { said } : {}),
            call: { name: s.call.name, from: s.call.from },
            shows: renderShows(game, s.shows, lang),
          };
        });
        send({ ...withId, type: "result", ok: true, steps, seen: latestSeen(game) });
        return;
      }

      // Validate viewer before committing writes so an invalid viewer never turns a committed step into ok:false.
      if (req.withViews) assertValidViewer(viewer);

      let reloaded = false;
      const callbacks = {
        onPreview: (text: string) => send({ ...withId, type: "preview", text }),
        onPhase: (phase: NarrationPhase) => {
          activePhase = phase;
          send({ ...withId, type: phase });
        },
        onDiscard: (request?: string) => {
          activePhase = null;
          send({ ...withId, type: "discard", ...(request ? { request } : {}) });
        },
        onStep: (step: { seq: number; parent: number | null; said?: string; shows: unknown }) => {
          activePhase = null;
          send({ ...withId, type: "step", ...step });
        },
        onReloaded: () => {
          reloaded = true;
        },
      };

      const emitOperationResult = async (outcome: Awaited<ReturnType<typeof runTrackedCall>>) => {
        activePhase = null;
        let views: RenderedView[] | undefined;
        let viewsError: PlainFailure | undefined;
        if (reloaded) {
          try {
            const snapshot = await buildScreenSnapshot(game, program, { language: lang, viewer, phase: null });
            send({ ...withId, type: "screen", ...snapshot });
          } catch (error) {
            viewsError = plainFailure(toFailure(error));
          }
        }
        if (req.withViews) {
          try {
            views = await renderViews(game, lang, viewer);
          } catch (error) {
            viewsError = plainFailure(toFailure(error));
          }
        }
        send({
          ...withId,
          type: "result",
          ok: outcome.ok,
          ...(outcome.ok ? { value: outcome.value } : { error: outcome.error }),
          ...(outcome.handoffError ? { handoffError: outcome.handoffError } : {}),
          ...(views ? { views } : {}),
          ...(viewsError ? { viewsError } : {}),
          seen: outcome.seen,
        });
      };

      if (req.op === "resume") {
        await emitOperationResult(await runTrackedResume(game, { language: lang, ...callbacks }));
        return;
      }
      if (req.op === "call") {
        if (typeof req.name !== "string" || !req.name.includes("/")) {
          send({ ...withId, type: "result", ok: false, error: plainFailure(fail("invalid_input", 'Expected "name": "<contract@1/method>"')), seen: latestSeen(game) });
          return;
        }
        const outcome = await runTrackedCall(game, program.packs, {
          name: req.name,
          input: req.input === undefined ? defaultCallInput(game, req.name) : req.input,
          language: lang,
          request: req.request,
          seen: req.seen,
          actor: req.actor,
          ...callbacks,
        });
        await emitOperationResult(outcome);
        return;
      }
      send({ ...withId, type: "result", ok: false, error: plainFailure(fail("invalid_input", `Unknown op ${String(req.op)}`)), seen: latestSeen(game) });
    } catch (error) {
      activePhase = null;
      send({ ...withId, type: "result", ok: false, error: plainFailure(toFailure(error)), seen: latestSeen(game) });
    }
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      if (Buffer.byteLength(rawLine, "utf8") > MAX_STDIO_LINE_BYTES) {
        send({ type: "result", ok: false, error: plainFailure(fail("invalid_input", "Request line exceeds 1 MiB limit")), seen: latestSeen(game) });
        continue;
      }
      const line = rawLine.trim();
      if (!line) continue;
      let req: StdioRequest;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected JSON object");
        req = parsed as StdioRequest;
      } catch (error) {
        send({ type: "result", ok: false, error: plainFailure(fail("invalid_input", error instanceof Error ? error.message : String(error))), seen: latestSeen(game) });
        continue;
      }
      const id = req.id;
      const withId = id !== undefined ? { id } : {};
      if (req.v !== undefined && req.v !== 1) {
        send({ ...withId, type: "result", ok: false, error: plainFailure(fail("invalid_input", `Unsupported protocol version ${String(req.v)}`)), seen: latestSeen(game) });
        continue;
      }

      // Stop bypasses the serial queue and mirrors kernel stop() semantics for queued requests.
      if (req.op === "stop") {
        try {
          game.stop(req.request, req.actor);
          if (req.request !== undefined) {
            const targetActor = req.actor ?? "local";
            for (const q of queued) if (q.actor === targetActor && q.request === req.request) q.cancelled = true;
          } else if (req.actor !== undefined) {
            for (const q of queued) if (q.actor === req.actor) q.cancelled = true;
          }
          send({ ...withId, type: "result", ok: true, seen: latestSeen(game) });
        } catch (error) {
          send({ ...withId, type: "result", ok: false, error: plainFailure(toFailure(error)), seen: latestSeen(game) });
        }
        continue;
      }

      const item: QueuedItem = { op: req.op, actor: req.actor ?? "local", request: req.request, cancelled: false };
      enqueue(item, () => handleQueued(req, withId, item));
    }
    await chain;
  } finally {
    rl.close();
  }
}
