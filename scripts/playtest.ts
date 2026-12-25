import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pick, type Game, type Json, type ReadableBlock } from "#kernel";
import { createProgram, loadWorld, programOptions } from "../cli/program.ts";

/**
 * Plays a fixed list of lines and measures speed, cost, cache and memory. Whether it is fun, a person
 * has to judge from story.md. Compare two runs before and after a change; one run alone says little.
 */
const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: { language: { type: "string", default: "en" }, out: { type: "string" }, models: programOptions.models },
});
const [path] = positionals;
if (!path || !args.out) throw new Error("Usage: node scripts/playtest.ts <playtest.json> --out <folder> [--language en] [--models <models.json>]");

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
const game = await kernel.create({
  id: "game",
  ...(await loadWorld(playtest.world, args.language)).start,
});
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
    const choices = (await game.views()).filter(({ place }) => place === "focus").map(({ block }) => block).find((block) => block.type === "choices");
    if (!choices) return;
    await call(choices.options[0]!.call, choices.options[0]!.input);
  }
  throw new Error("The choices never end");
}

await settle();
const forgotten: string[] = [];
const missedFights: number[] = [];
const fights = () => game.steps().filter((s) => s.changes.some((c) => c.key === "holder" && c.value === "official.combat")).length;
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
  if (expected && !answer.toLowerCase().includes(expected.toLowerCase())) forgotten.push(`turn ${index + 1}: no "${expected}"`);
}
await playOut(game);
writeFileSync(join(args.out, "story.md"), story.join("\n\n"));

type Text = { name: string; ms: number; input: { purpose: string; messages: unknown[]; tools: unknown[] }; result: { ok: boolean; value?: { usage: Record<"input" | "cached" | "output", number> } } };
const records = readFileSync(debug, "utf8")
  .trimEnd()
  .split("\n")
  .map((line) => JSON.parse(line) as Text);
const requests = records.filter((record) => record.name === "model@1/text" && record.result.ok);
const sum = (key: "input" | "cached" | "output") => requests.reduce((n, r) => n + (r.result.value?.usage[key] ?? 0), 0);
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
  tokens: { input: sum("input"), cached: sum("cached"), output: sum("output"), lastInput: told.at(-1)?.result.value?.usage.input },
  ms: { story: median("narrate"), judge: median("judge"), suggest: median("suggest"), slowest: times.at(-1) },
};
writeFileSync(join(args.out, "summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
