import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { createKernel, toFailure, type Block, type Game, type Json, type Result } from "#kernel";
import { combatPlugin } from "../plugins/combat/index.ts";
import { modelDemo } from "../plugins/model-demo/index.ts";
import { modelVercel } from "../plugins/model-vercel/index.ts";
import { narrator } from "../plugins/narrator/index.ts";
import { storageJsonl } from "../plugins/storage-jsonl/index.ts";

const { values: args } = parseArgs({
  options: {
    game: { type: "string", default: "default" },
    dir: { type: "string", default: join(homedir(), ".covel-v3", "games") },
    world: { type: "string" },
  },
});
const { COVEL_MODEL_URL: baseURL, COVEL_MODEL_KEY: apiKey, COVEL_MODEL: modelName } = process.env;

const out = (text: string) => process.stdout.write(text);
let options: Extract<Block, { type: "choices" }>["options"] = [];
let previewed = "";

function print(block: Block): void {
  if (block.type === "text") out(`\n${block.text}\n`);
  else if (block.type === "card")
    out(`\n[${block.title}] ${block.rows.map(([name, value]) => `${name} ${value}`).join(" | ")}\n`);
  else {
    options = block.options;
    out(`${options.map((option, index) => `${index + 1}. ${option.label}`).join("  ")}\n`);
  }
}

async function printViews(game: Game): Promise<void> {
  options = [];
  for (const { block } of await game.views()) print(block);
  out("\n> ");
}

function report(result: Result | undefined): void {
  if (result && !result.ok)
    out(`\n! ${result.error.message}\n  This step was not saved.${result.error.retryable ? " /retry tries again." : ""}\n`);
  previewed = "";
}

/** Goes back to before the last thing the player did. */
function undo(game: Game): Promise<Result> | undefined {
  const last = game.steps().findLast((step) => step.call.from.type === "player" && step.call.name !== "kernel@1/goto");
  if (last?.parent == null) return undefined;
  return game.call("kernel@1/goto", { step: last.parent });
}

async function start(): Promise<Game> {
  const kernel = createKernel({
    plugins: [
      storageJsonl(args.dir),
      baseURL && modelName ? modelVercel({ baseURL, apiKey, model: modelName }) : modelDemo(),
      narrator,
      combatPlugin,
    ],
  });
  try {
    return await kernel.open(args.game);
  } catch (error) {
    if (toFailure(error).code !== "not_found") throw error;
  }
  return kernel.create({
    id: args.game,
    plugins: [narrator.id, combatPlugin.id],
    main: narrator.id,
    settings: args.world ? { [narrator.id]: { world: await readFile(args.world, "utf8") } } : {},
  });
}

const game = await start();
if (!baseURL || !modelName) out("No model is set (COVEL_MODEL_URL, COVEL_MODEL); using fixed demo answers.\n");
for (const step of game.steps()) {
  const input = step.call.input as { text?: string } | null;
  if (input?.text) out(`\n> ${input.text}\n`);
  step.shows.forEach(print);
}
game.subscribe((event) => {
  if (event.type === "preview") {
    if (!previewed) out("\n");
    previewed += event.text;
    out(event.text);
    return;
  }
  if (event.type === "failed") return report({ ok: false, error: event.error });
  if (previewed) out("\n");
  for (const block of event.shows)
    // The preview has already printed the narrator's text, in the same order.
    if (block.type === "text" && previewed.startsWith(block.text)) previewed = previewed.slice(block.text.length);
    else print(block);
  previewed = "";
});
report(await game.resume());
await printViews(game);

/** The player's last call if it failed, for /retry. */
let failed: { name: string; input: Json } | undefined;
async function call(name: string, input: Json): Promise<void> {
  const result = await game.call(name, input);
  failed = result.ok ? undefined : { name, input };
  report(result);
}

for await (const raw of createInterface({ input: process.stdin })) {
  const line = raw.trim();
  if (line === "/quit") break;
  if (line === "/undo") {
    const undone = await undo(game);
    report(undone);
    failed = undefined;
    out(undone ? (undone.ok ? "\nBack to before your last action.\n" : "") : "\nNothing to undo.\n");
  } else if (line === "/retry") {
    if (failed) await call(failed.name, failed.input);
    else report(await game.resume());
  } else if (line) {
    const option = /^\d+$/.test(line) ? options[Number(line) - 1] : undefined;
    await (option ? call(option.call, option.input) : call("main@1/respond", { text: line }));
  }
  await printViews(game);
}
