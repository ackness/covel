import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { shortId, toFailure, translate, type Game, type Json, type ReadableBlock, type Result, type Shown } from "#kernel";
import { createProgram, hasModel, loadWorld } from "./program.ts";
import { readTexts } from "./texts.ts";

const { values: args } = parseArgs({
  options: {
    game: { type: "string", default: "default" },
    /** Starts another game, with a name of its own. */
    new: { type: "boolean", default: false },
    dir: { type: "string", default: join(homedir(), ".covel-v3", "games") },
    world: { type: "string", default: join(import.meta.dirname, "../worlds/mist-harbour") },
    /** What you read; a new game is also told in it. */
    language: { type: "string", default: Intl.DateTimeFormat().resolvedOptions().locale },
    debug: { type: "string" },
  },
});
const texts = readTexts(join(import.meta.dirname, "texts"));
const t = (key: string) => translate(texts, args.language, key) ?? key;

const out = (text: string) => process.stdout.write(text);
let options: Extract<ReadableBlock, { type: "choices" }>["options"] = [];
let previewed = "";

function print(game: Game, shown: Shown): void {
  const block = game.render(shown, args.language);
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
  for (const shown of await game.views()) print(game, shown);
  out("\n> ");
}

function report(result: Result | undefined): void {
  if (result && !result.ok) {
    const { code, message, retryable } = result.error;
    out(`\n! ${t(code)} (${message})\n  ${t("not_saved")}${retryable ? ` ${t("retry")}` : ""}\n`);
  }
  previewed = "";
}

/** Goes back to before the last thing the player did. */
function undo(game: Game): Promise<Result> | undefined {
  const last = game.steps().findLast((step) => step.call.from.type === "player" && step.call.name !== "kernel@1/goto");
  if (last?.parent == null) return undefined;
  return game.call("kernel@1/goto", { step: last.parent });
}

async function start(): Promise<Game> {
  const program = createProgram({ games: args.dir, debug: args.debug });
  if (!args.new) {
    try {
      return await program.open(args.game);
    } catch (error) {
      if (toFailure(error).code !== "not_found") throw error;
    }
  }
  const { title, start } = await loadWorld(args.world, args.language);
  const id = args.new ? shortId(basename(args.world)) : args.game;
  out(`${title} (--game ${id})\n`);
  return program.create({ id, ...start });
}

const game = await start();
if (!hasModel) out(`${t("no_model")}\n`);
for (const step of game.steps()) {
  const input = step.call.input as { text?: string } | null;
  if (input?.text) out(`\n> ${input.text}\n`);
  for (const shown of step.shows) print(game, shown);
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
  for (const shown of event.shows) {
    const { block } = shown;
    // The preview has already printed the narrator's text, in the same order.
    if (block.type === "text" && typeof block.text === "string" && previewed.startsWith(block.text)) previewed = previewed.slice(block.text.length);
    else print(game, shown);
  }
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
    out(undone ? (undone.ok ? `\n${t("undone")}\n` : "") : `\n${t("nothing_to_undo")}\n`);
  } else if (line === "/retry") {
    if (failed) await call(failed.name, failed.input);
    else report(await game.resume());
  } else if (line) {
    const option = /^\d+$/.test(line) ? options[Number(line) - 1] : undefined;
    await (option ? call(option.call, option.input) : call("main@1/respond", { text: line }));
  }
  await printViews(game);
}
