import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pick, type Game, type Json, type ReadableBlock } from "#kernel";
import { estimateCost } from "../cli/model-shared.ts";
import { readModelsConfig } from "../cli/models.ts";
import { createProgram, formPayload, loadWorld, programOptions, solveForm, type ReadableForm } from "../cli/program.ts";

/**
 * Plays a fixed list of lines and measures speed, cost, cache and memory. Whether it is fun, a person
 * has to judge from story.md. Compare two runs before and after a change; one run alone says little.
 */
const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    language: { type: "string", default: "en" },
    out: { type: "string" },
    models: programOptions.models,
    "compact-at": { type: "string" },
  },
});
const [path] = positionals;
if (!path || !args.out)
  throw new Error("Usage: node scripts/playtest.ts <playtest.json> --out <folder> [--language en] [--models <models.json>] [--compact-at <chars>]");

type Turn = {
  /** By language; a playtest in another language uses the English lines. */
  say: Record<string, string>;
  /** Words the answer needs if the narrator remembers. Only checked in a language that has them. */
  expect?: Record<string, string>;
  /** This line must start a fight. */
  fight?: boolean;
};
const playtest = JSON.parse(readFileSync(path, "utf8")) as { world: string; turns: Turn[] };
mkdirSync(args.out, { recursive: true });
const debug = join(args.out, "debug.jsonl");
rmSync(debug, { force: true });

const { kernel } = await createProgram({ games: ":memory:", models: args.models, debug });
const loaded = (await loadWorld(playtest.world, args.language)).start;
if (args["compact-at"] !== undefined) {
  const compactAt = Number(args["compact-at"]);
  if (!Number.isInteger(compactAt) || compactAt < 1000) throw new Error("--compact-at must be an integer >= 1000");
  loaded.settings = {
    ...loaded.settings,
    "official.narrator": { ...(loaded.settings["official.narrator"] as Record<string, Json> | undefined), compactAt },
  };
}
const game = await kernel.create({ id: "game", ...loaded });
const story: string[] = [];
let answer = "";
const failures: string[] = [];
game.subscribe((event) => {
  if (event.type === "failed") failures.push(event.error.message);
  if (event.type !== "step") return;
  for (const shown of event.shows) {
    const text = readable(game.render(shown));
    if (!text) continue;
    answer += `${text}\n`;
    story.push(text);
  }
});

function readable(block: ReadableBlock): string {
  if (block.type === "text") return block.text;
  if (block.type === "card") return `[${block.title}] ${block.rows.map(({ name, value }) => `${name} ${value}`).join(" | ")}`;
  if (block.type === "choices") return block.options.map((option) => option.label).join(" / ");
  if (block.type === "form") return `${block.title ? `[${block.title}] ` : ""}${block.submit}`;
  return "";
}

/** A model that stumbles once is normal, so every call gets a second try; both count in the numbers. */
async function call(name: string, input: Json): Promise<void> {
  let result = await game.call(name, input);
  if (!result.ok && result.error.retryable) {
    failures.push(result.error.message);
    result = await game.call(name, input);
  }
  if (!result.ok) throw new Error(`${name}: ${result.error.message}`);
  await settle();
}

async function settle(): Promise<void> {
  for (let tries = 0; tries < 3; tries++) {
    const result = await game.resume();
    if (!result || result.ok) return;
    failures.push(result.error.message);
  }
  throw new Error("The game cannot go on");
}

/** Takes the first option until the story goes on. */
async function playOut(game: Game): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const focus = (await game.views()).filter(({ place }) => place === "focus");
    const formView = focus.find(({ block }) => block.type === "form");
    if (formView) {
      const rendered = game.render(formView) as ReadableForm;
      await call(rendered.call, formPayload(rendered, solveForm(rendered)));
      continue;
    }
    const choices = focus.map(({ block }) => block).find((block) => block.type === "choices");
    if (!choices) return;
    await call(choices.options[0]!.call, choices.options[0]!.input);
  }
  throw new Error("The choices never end");
}

await settle();
const forgotten: string[] = [];
const forgottenBefore: string[] = [];
const forgottenAfter: string[] = [];
const missedFights: number[] = [];
const fights = () => game.steps().filter((s) => s.changes.some((c) => c.key === "holder" && c.value === "official.combat")).length;
const compacted = () => game.steps().some((s) => s.changes.some((c) => c.plugin === "official.narrator" && c.key === "summary"));
for (const [index, turn] of playtest.turns.entries()) {
  await playOut(game);
  const text = pick(turn.say, args.language)!;
  story.push(`> ${index + 1}. ${text}`);
  answer = "";
  const before = fights();
  await call("main@1/respond", { text });
  if (turn.fight && fights() === before) missedFights.push(index + 1);
  const translated = text !== turn.say.en || new Intl.Locale(args.language).language === "en";
  const expected = translated && turn.expect ? pick(turn.expect, args.language) : undefined;
  if (expected && !answer.toLowerCase().includes(expected.toLowerCase())) {
    const miss = `turn ${index + 1}: no "${expected}"`;
    forgotten.push(miss);
    (compacted() ? forgottenAfter : forgottenBefore).push(miss);
  }
}
await playOut(game);
writeFileSync(join(args.out, "story.md"), story.join("\n\n"));

type Text = {
  name: string;
  ms: number;
  input: { purpose: string; messages: { role: string; text: string }[]; tools: unknown[] };
  result: { ok: boolean; value?: { model?: string; text?: string; usage: { input: number; cached: number; cacheWrite?: number; output: number } } };
};
const records = readFileSync(debug, "utf8")
  .trimEnd()
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Text);
const requests = records.filter((record) => record.name === "model@1/text" && record.result.ok);
const sum = (key: "input" | "cached" | "cacheWrite" | "output") => requests.reduce((n, r) => n + (r.result.value?.usage[key] ?? 0), 0);
const cacheWrite = sum("cacheWrite");
const modelsConfig = (() => { try { return readModelsConfig(args.models); } catch { return undefined; } })();
let costTotal = 0, pricedCalls = 0;
if (modelsConfig) {
  for (const r of requests) {
    const val = r.result.value;
    if (!val?.model) continue;
    const c = estimateCost(modelsConfig, val.model, val.usage);
    if (c !== undefined) { costTotal += c; pricedCalls++; }
  }
}
const median = (purpose: string) => {
  const ms = requests.filter((r) => r.input.purpose === purpose).map((r) => r.ms).sort((a, b) => a - b);
  return ms[Math.floor(ms.length / 2)];
};
const times = requests.map((r) => r.ms).sort((a, b) => a - b);
const told = requests.filter((request) => request.input.purpose === "narrate");
const extendsPrevious = (request: Text, i: number) => {
  const { messages: before, tools } = told[i - 1]?.input ?? { messages: [], tools: request.input.tools };
  return JSON.stringify(request.input.tools) === JSON.stringify(tools) && JSON.stringify(request.input.messages.slice(0, before.length)) === JSON.stringify(before);
};

// Replay committed steps to capture remembered facts and notes before and after each compaction.
const liveTold = new Map<string, string>();
let keptNotes: { text: string }[] = [];
let latestSummary: { upTo?: number; until?: number; text: string } | undefined;
const stepSnapshots: { before: { liveFacts: number; notes: string[] }; after: { liveFacts: number; notes: string[] } }[] = [];
for (const step of game.steps()) {
  const hadCompaction = step.changes.some((c) => c.plugin === "official.narrator" && c.key === "summary");
  const before = { liveFacts: liveTold.size, notes: keptNotes.map((n) => n.text) };
  for (const change of step.changes) {
    if (change.plugin === "official.narrator" && change.key === "told" && change.value && typeof change.value === "object") {
      for (const [k, v] of Object.entries(change.value as Record<string, string | null>)) {
        if (v === null) liveTold.delete(k);
        else liveTold.set(k, v);
      }
    }
    if (change.plugin === "official.narrator" && change.key === "summary" && change.value && typeof change.value === "object")
      latestSummary = change.value as { upTo?: number; until?: number; text: string };
    if (change.plugin === "official.journal" && change.key === "kept" && Array.isArray(change.value))
      keptNotes = change.value as { text: string }[];
  }
  if (hadCompaction) stepSnapshots.push({ before, after: { liveFacts: liveTold.size, notes: keptNotes.map((n) => n.text) } });
}

const promptChars = (request: Text) => request.input.messages.reduce((n, m) => n + m.text.length, 0);
const measure = (request: Text | undefined) =>
  request
    ? {
        inputTokens: request.result.value?.usage.input ?? 0,
        cachedTokens: request.result.value?.usage.cached ?? 0,
        promptChars: promptChars(request),
        messages: request.input.messages.length,
      }
    : null;
const events: {
  before: (ReturnType<typeof measure> & { liveFacts: number; notes: string[] }) | null;
  after: (ReturnType<typeof measure> & { liveFacts: number; notes: string[] }) | null;
}[] = [];
let lastNarrate: Text | undefined;
let awaitingAfter: Text | undefined;
let snapIdx = 0;
for (const record of records) {
  if (record.name !== "model@1/text") continue;
  if (!record.result.ok) {
    // Clear armed compaction when its paired narrate fails and rolls back the step.
    if (record.input.purpose === "narrate") awaitingAfter = undefined;
    continue;
  }
  if (record.input.purpose === "compact" && record.result.value?.text?.trim()) {
    awaitingAfter = lastNarrate;
  } else if (record.input.purpose === "narrate") {
    if (awaitingAfter) {
      const snap = stepSnapshots[snapIdx++];
      const beforeM = measure(awaitingAfter);
      const afterM = measure(record);
      events.push({
        before: beforeM ? { ...beforeM, liveFacts: snap?.before.liveFacts ?? 0, notes: snap?.before.notes ?? [] } : null,
        after: afterM ? { ...afterM, liveFacts: snap?.after.liveFacts ?? 0, notes: snap?.after.notes ?? [] } : null,
      });
      awaitingAfter = undefined;
    }
    lastNarrate = record;
  }
}

const summary = {
  language: args.language,
  requests: requests.length,
  failures,
  /** Also those the player never saw, such as a bookkeeping call that went wrong. */
  failedCalls: records.filter((record) => !record.result.ok).map((record) => record.name),
  forgotten,
  brokenPrefixes: told.filter((request, i) => !extendsPrevious(request, i)).length,
  fights: fights(),
  missedFights,
  tokens: { input: sum("input"), cached: sum("cached"), ...(cacheWrite > 0 ? { cacheWrite } : {}), output: sum("output"), lastInput: told.at(-1)?.result.value?.usage.input },
  ...(pricedCalls > 0 ? { cost: costTotal } : {}),
  compaction: {
    count: events.length,
    events,
    forgottenBefore,
    forgottenAfter,
    remembered: {
      liveFacts: liveTold.size,
      notes: keptNotes.map((n) => n.text),
      condensedTurns: latestSummary ? (latestSummary.until ?? Math.floor(((latestSummary.upTo ?? 1) - 1) / 2)) : 0,
      summary: latestSummary?.text ?? null,
    },
  },
  ms: { story: median("narrate"), judge: median("judge"), suggest: median("suggest"), compact: median("compact"), slowest: times.at(-1) },
};
writeFileSync(join(args.out, "summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
