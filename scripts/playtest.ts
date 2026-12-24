import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pick, type Game, type ReadableBlock } from "#kernel";
import { createProgram, loadWorld } from "../cli/program.ts";

/**
 * Plays a fixed list of lines and measures speed, cost, cache and memory. Whether it is fun, a person
 * has to judge from story.md. Compare two runs before and after a change; one run alone says little.
 */
const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: { language: { type: "string", default: "en" }, out: { type: "string" } },
});
const [path] = positionals;
if (!path || !args.out) throw new Error("Usage: node scripts/playtest.ts <playtest.json> --out <folder> [--language en]");

type Turn = {
  /** By language; a playtest in another language uses the English lines. */
  say: Record<string, string>;
  /** Words the answer needs if the narrator remembers. Only checked in a language that has them. */
  expect?: Record<string, string>;
  /** This line must start a fight. */
  fight?: boolean;
};
const base = new Intl.Locale(args.language).language;
const playtest = JSON.parse(readFileSync(path, "utf8")) as { world: string; turns: Turn[] };
mkdirSync(args.out, { recursive: true });
const debug = join(args.out, "debug.jsonl");
rmSync(debug, { force: true });
rmSync(join(args.out, "game.jsonl"), { force: true });

const game = await createProgram({ games: args.out, debug }).create({
  id: "game",
  ...(await loadWorld(playtest.world, args.language)),
});
const story: string[] = [];
let answer = "";
const failures: string[] = [];
game.subscribe((event) => {
  if (event.type === "failed") failures.push(event.error.message);
  if (event.type !== "step") return;
  for (const shown of event.shows) {
    const text = readable(game.render(shown));
    answer += `${text}\n`;
    story.push(text);
  }
});

function readable(block: ReadableBlock): string {
  if (block.type === "text") return block.text;
  if (block.type === "card") return `[${block.title}] ${block.rows.map((row) => row.join(" ")).join(" | ")}`;
  return block.options.map((option) => option.label).join(" / ");
}

/** A model that stumbles once is normal, so every call gets a second try; both count in the numbers. */
async function call(name: string, input: null | { text: string }): Promise<void> {
  let result = await game.call(name, input);
  if (!result.ok && result.error.retryable) {
    failures.push(result.error.message);
    result = await game.call(name, input);
  }
  if (!result.ok) throw new Error(`${name}: ${result.error.message}`);
  await game.resume();
}

/** Takes the first option until the story goes on. */
async function playOut(game: Game): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const choices = (await game.views()).map(({ block }) => block).find((block) => block.type === "choices");
    if (!choices) return;
    await call(choices.options[0]!.call, null);
  }
  throw new Error("The choices never end");
}

await game.resume();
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
  const expected = turn.expect?.[base];
  if (expected && !answer.includes(expected)) forgotten.push(`turn ${index + 1}: no "${expected}"`);
}
await playOut(game);
writeFileSync(join(args.out, "story.md"), story.join("\n\n"));

type Text = { name: string; ms: number; input: { messages: unknown[] }; result: { ok: boolean; value?: { usage: Record<"input" | "cached" | "output", number> } } };
const requests = readFileSync(debug, "utf8")
  .trimEnd()
  .split("\n")
  .map((line) => JSON.parse(line) as Text)
  .filter((record) => record.name === "model@1/text");
const sum = (key: "input" | "cached" | "output") => requests.reduce((n, r) => n + (r.result.value?.usage[key] ?? 0), 0);
const times = requests.map((r) => r.ms).sort((a, b) => a - b);
const extendsPrevious = (request: Text, i: number) => {
  const before = requests[i - 1]?.input.messages ?? [];
  return JSON.stringify(request.input.messages.slice(0, before.length)) === JSON.stringify(before);
};
const summary = {
  language: args.language,
  requests: requests.length,
  failures,
  forgotten,
  brokenPrefixes: requests.filter((request, i) => !extendsPrevious(request, i)).length,
  fights: fights(),
  missedFights,
  tokens: { input: sum("input"), cached: sum("cached"), output: sum("output"), lastInput: requests.at(-1)?.result.value?.usage.input },
  ms: { median: times[Math.floor(times.length / 2)], slowest: times.at(-1) },
};
writeFileSync(join(args.out, "summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
