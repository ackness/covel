import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fail, toFailure, translate, type Game, type Json, type Place, type ReadableBlock, type Result, type Shown } from "#kernel";
import { createProgram, forkGame, formPayload, missingAssets, packHelp, restore, saidIn, save, trySolveForm, type ReadableForm } from "./program.ts";
import type { Proposal } from "#contracts/propose";
import { proposalCards } from "./shared.ts";
import { describePlugins } from "./packs.ts";
import {
  activePlayerSettings,
  buildScreenSnapshot,
  checkGameChange,
  createGameFromOptions,
  defaultCallInput,
  parseKeyValueInput,
  playCliOptions,
  renderViews,
  reportCliFailure,
  cliEnvDefaults,
  splitShellLikeArgs,
} from "./session.ts";
import {
  createStreamSanitizer,
  formatBlockForTerminal,
  formatFormBudget,
  hasActiveFocus,
  isFocusLockedPanel,
  loadDisplayPack,
  orderViewsForTerminal,
  printTerminalViews,
  resolveBlockStyle,
  sanitizeTerminalText,
  type DisplayPack,
} from "./terminal.ts";
import { runStdio } from "./stdio.ts";
import { readTexts } from "./texts.ts";

export async function runPlay(argv = process.argv.slice(2)): Promise<void> {
const { values: args } = parseArgs({ args: argv, options: playCliOptions() });
const texts = readTexts(join(import.meta.dirname, "texts"));
const t = (key: string, values?: Record<string, string | number>) => translate(texts, args.language, key, values) ?? key;
const replCollapseLabel = (count: number) => t("cli.collapsed_repl", { count });

if (args.help) {
  console.log(`Usage: covel play [options]
  --world <id|folder>  Start in this world (default mistport)
  --with <id|folder>   Add an extension at the start (repeatable)
  --gameplay <pack>    Start with a named gameplay pack (story, tabletop-rpg, visual-novel, chronicle, minimal, ensemble, gm, spectator)
  --plugins <ids>      Override enabled plugins (comma-separated or repeatable)
  --without <ids>      Remove plugins from the starting set (comma-separated or repeatable)
  --persona-name <n>   Set player character name for worlds without character creation
  --persona <text>     Set player persona description for worlds without character creation
  --game <name>        Open or create a named game (default: $COVEL_GAME or "default")
  --save <file>        Write this game to a new file and exit
  --restore <file>     Play a new copy of a saved game
  --new                Start a fresh game (generates a name unless --game is passed)
  --language <tag>     Choose the reader's language and the language of a new game (default: $COVEL_LANGUAGE or locale)
  --demo               Use fixed answers and ignore model configuration
  --models <file>      Read model configuration from this file
  --debug <file>       Append calls to this private JSONL log
  --display <id|path>  Apply a declarative CLI display pack (default: $COVEL_DISPLAY; ignored under --safe)
  --safe               Safe Mode: disable display packs & third-party host providers ($COVEL_SAFE=1)
  --stdio              Run persistent NDJSON v1 protocol (close stdin / EOF to exit; "stop" cancels an active call)
${packHelp}

${t("cli.help")}

NDJSON --stdio examples (one JSON object per line on stdin):
  {"id":"s1","op":"screen","v":1,"tail":20}
  {"id":"1","op":"view","viewer":"local"}
  {"id":"2","op":"inspect","name":"check@1/roll"}
  {"id":"3","op":"call","name":"main@1/respond","input":{"text":"Look around"},"request":"r1","seen":1,"withViews":true}
  {"id":"4","op":"resume","withViews":true}
  {"id":"5","op":"steps","tail":5,"all":false}
  {"id":"6","op":"stop","request":"turn-3"}`);
  return;
}

const selectedGame = args.game ?? cliEnvDefaults().game;
if (args.stdio) {
  if (args.save || args.restore) throw fail("invalid_input", "--stdio cannot be combined with --save or --restore");
  if (!selectedGame && !args.new) throw fail("invalid_input", "Specify --game <id> (existing) or --new [--world <id>] for --stdio");
  const program = await createProgram(args);
  try {
    const game = args.new
      ? (await createGameFromOptions(program, args)).game
      : await program.kernel.open(selectedGame!);
    await runStdio(game, program, args.language);
  } finally {
    await program.close();
  }
  return;
}

const targetGame = selectedGame ?? "default";

const out = (text: string) => process.stdout.write(sanitizeTerminalText(text));
let displayPack: DisplayPack | undefined;
let options: Extract<ReadableBlock, { type: "choices" }>["options"] = [];
let forms: ReadableForm[] = [];
let focusForm: ReadableForm | undefined;
let previewed = "";
const previewSanitizer = createStreamSanitizer();

const FORM_PAIR = /(?:"([^"]+)"|'([^']+)'|([^\s=]+))=(?:"([^"]*)"|'([^']*)'|(\S*))/g;
function checkFormValues(form: ReadableForm, values: Record<string, Json>): { ok: true } | { ok: false; reason?: string } {
  const costs = form.budget?.costs;
  let spent = 0;
  for (const f of form.fields) {
    const v = values[f.name];
    if (f.kind === "number") {
      const base = f.base ?? f.min;
      if (typeof v !== "number" || !Number.isInteger(v) || v < f.min || v > f.max || (v - f.min) % f.step !== 0) {
        return { ok: false, reason: `${t("cli.form_range", { field: f.name, min: f.min, max: f.max })}${f.step > 1 ? ` (step ${f.step})` : ""}` };
      }
      if (costs) { if (v < base || v - base >= costs.length) return { ok: false }; spent += costs[v - base]!; } else if (form.budget) spent += v - base;
    } else if (f.kind === "select" ? typeof v !== "string" || !f.options.some((o) => o.value === v) : typeof v !== "string") {
      return { ok: false, reason: t("cli.form_invalid_value", { field: f.name }) };
    }
  }
  if (form.budget) {
    if (spent > form.budget.total) return { ok: false, reason: t("cli.form_budget_exceeded", { spent, total: form.budget.total }) };
    if (form.budget.exact && spent !== form.budget.total) return { ok: false, reason: t("cli.form_budget_exact", { spent, total: form.budget.total }) };
  }
  return { ok: true };
}
let lastFormReason: string | undefined;
function parseFormArgs(form: ReadableForm, text: string): Record<string, Json> | null {
  lastFormReason = undefined;
  const trimmed = text.trim(), values: Record<string, Json> = Object.fromEntries(form.fields.map((f) => [f.name, f.value]));
  if (!trimmed) { const c = checkFormValues(form, values); if (!c.ok) lastFormReason = c.reason; return c.ok ? values : null; }
  if (trimmed.toLowerCase() === "auto") { const s = trySolveForm(form); return s && checkFormValues(form, s).ok ? s : null; }
  const byName = new Map(form.fields.map((f) => [f.name, f]));
  let matched = 0;
  for (const [, k1, k2, kb, q1, q2, bare] of trimmed.matchAll(FORM_PAIR)) {
    const field = byName.get((k1 ?? k2 ?? kb)!), rawVal = q1 ?? q2 ?? bare ?? "";
    if (!field || (field.kind === "number" && !/^-?\d+$/.test(rawVal))) return null;
    values[field.name] = field.kind === "number" ? Number(rawVal) : rawVal; matched++;
  }
  if (!(matched > 0 && trimmed.replace(FORM_PAIR, "").trim() === "")) return null;
  const c = checkFormValues(form, values);
  if (!c.ok) { lastFormReason = c.reason; return null; }
  return values;
}

function printForm(block: ReadableForm, idx: number, isFocus: boolean): void {
  const key = (n: string) => (/\s/.test(n) ? JSON.stringify(n) : n);
  const { budget, perFieldBase } = formatFormBudget(block);
  const desc = block.fields.map((f) => {
    const head = f.label && f.label !== f.name ? `${key(f.name)}(${f.label})` : key(f.name);
    if (f.kind === "number") {
      const baseNote = perFieldBase || (f.base !== undefined && f.base !== f.min && !block.budget) ? `,base=${f.base ?? f.min}` : "";
      return `${head}=${f.value}[${f.min}..${f.max}${f.step > 1 ? ` step ${f.step}` : ""}${baseNote}]`;
    }
    return f.kind === "select" ? `${head}=${f.value}{${f.options.map((o) => (o.label === o.value ? o.value : `${o.value}:${o.label}`)).join("|")}}` : `${head}=${JSON.stringify(f.value)}`;
  }).join(" ");
  out(`\n[F${idx}] ${block.title ? `[${block.title}] ` : ""}${budget}${desc} -> ${block.submit}${isFocus ? ` (${block.budget ? "auto | " : ""}key=val | Enter)` : ""}\n`);
}

function printBlock(view: { plugin: string; place?: Place; block: ReadableBlock }, silent = false): void {
  const { block } = view;
  if (block.type === "sound") return;
  const style = displayPack ? resolveBlockStyle(view, displayPack) : undefined;
  if (block.type === "choices") {
    const taken = options.length; // Several lists can be open at once.
    options.push(...block.options);
    if (!silent) {
      const { lines } = formatBlockForTerminal(block, taken, { style });
      if (lines.length) out(`${taken === 0 ? "\n" : ""}${lines.join("\n")}\n`);
    }
    return;
  }
  if (silent) return;
  const collapseLong = view.place === "panel" || view.place === "status";
  const { lines } = formatBlockForTerminal(block, 0, { collapseLong, collapseLabel: replCollapseLabel, style });
  if (lines.length) out(`\n${lines.join("\n")}\n`);
}

function print(game: Game, shown: Shown & { place?: Place }, silent = false): void {
  printBlock({ plugin: shown.plugin, place: shown.place, block: game.render(shown, args.language) }, silent);
}

let panel = "";
async function printViews(game: Game): Promise<void> {
  options = [];
  forms = [];
  focusForm = undefined;
  const renderedAll = await renderViews(game, args.language);
  const focusActive = hasActiveFocus(renderedAll);
  const views = orderViewsForTerminal(renderedAll).filter((v) => !isFocusLockedPanel(v, focusActive));
  const before = panel;
  const side = (place: Place) => place === "status" || place === "panel";
  const offsets = views
    .map((v, i) => (v.block.type === "choices" ? `${i}:${v.place}:${v.block.options.length}` : v.block.type === "form" ? `f${i}:${v.place}` : ""))
    .filter(Boolean)
    .join(",");
  panel = `${offsets}|${JSON.stringify(views.filter((v) => side(v.place) && v.block.type !== "sound"))}`;
  for (const view of views) {
    if (view.place === "scene") continue;
    const showNow = !side(view.place) || panel !== before;
    if (view.block.type === "form") {
      const form = view.block as ReadableForm;
      forms.push(form);
      if (view.place === "focus" && !focusForm) focusForm = form;
      if (showNow) printForm(form, forms.length, view.place === "focus");
    } else printBlock(view, !showNow);
  }
  out("\n> ");
}

function report(result: Result | undefined): void {
  if (result && !result.ok) {
    const { code, message, retryable } = result.error;
    out(`\n! ${t(code)} (${message})\n  ${t("not_saved")}${retryable ? ` ${t("retry_hint")}` : ""}\n`);
  }
  previewed = "";
}

let program: Awaited<ReturnType<typeof createProgram>>;
try {
  program = await createProgram({ ...args, demo: args.demo || Boolean(args.save) });
} catch (error) {
  if (toFailure(error).code === "v1_save") {
    console.error(t("v1_save"));
    process.exit(1);
  }
  throw error;
}
const { kernel, hasModel, modelConfigError, packs } = program;
if (!args.safe && args.display) {
  const loaded = loadDisplayPack(args.display, packs, args.packs);
  if (loaded.error) console.error(`! display fallback (${args.display}): ${loaded.error}`);
  else displayPack = loaded.pack;
}

try {
if (args.save) {
  try {
    const data = await save(kernel, targetGame);
    await writeFile(args.save, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    console.log(t("save_warning"));
  } catch (error) {
    console.error(t(toFailure(error).code === "not_found" ? "not_found" : "save_failed"));
    process.exitCode = 1;
  }
  return;
}

async function start(): Promise<Game | undefined> {
  if (args.restore) {
    try {
      const game = await restore(kernel, packs, JSON.parse(await readFile(args.restore, "utf8")));
      const count = missingAssets(game, program.assets);
      if (count) out(t("missing_assets", { count }) + "\n");
      out(`--game ${game.id}\n`);
      return game;
    } catch (error) {
      const { code } = toFailure(error);
      console.error(t(code === "internal" ? "invalid_save" : code));
      process.exitCode = 1;
      return undefined;
    }
  }
  if (!args.new) {
    try {
      return await kernel.open(targetGame);
    } catch (error) {
      if (toFailure(error).code !== "not_found") throw error;
    }
  }
  const { title, game: created } = await createGameFromOptions(program, { ...args, game: args.new ? args.game : targetGame });
  out(`${title} (--game ${created.id})\n`);
  return created;
}

const started = await start();
if (!started) return;
const game = started;
if (modelConfigError) out(`! ${modelConfigError}\n`);
else if (!hasModel && !args.demo) out(`${t(process.env.COVEL_CLI_INVOKED === "covel" ? "cli.no_model" : "no_model")}\n`);
function printStory(): void {
  for (const step of game.steps()) {
    const said = saidIn(step);
    if (said) out(`\n> ${said}\n`);
    for (const shown of step.shows) print(game, shown);
  }
}
let handoffFailure: Result | undefined;
printStory();
game.subscribe((event) => {
  if (event.type === "event") return;
  if (event.type === "preview") {
    if (!previewed) out("\n");
    previewed += event.text;
    const clean = previewSanitizer.push(event.text);
    if (clean) process.stdout.write(clean);
    return;
  }
  if (event.type === "failed") {
    const tail = previewSanitizer.flush();
    if (tail) process.stdout.write(tail);
    autoStop = true;
    handoffFailure = { ok: false, error: event.error };
    return;
  }
  if (event.type === "reloaded") return printStory(); // Somebody else played on, or went back.
  const tail = previewSanitizer.flush();
  if (tail) process.stdout.write(tail);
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

let pending: Proposal["add"] | undefined;
/** The last failed call for /retry. A stored request is safe to repeat if only the answer was lost. */
let failed: { name: string; input: Json; request: string } | undefined;
async function call(name: string, input: Json, request: string = crypto.randomUUID()): Promise<Result> {
  let seen: number | undefined;
  try { seen = checkGameChange(game, packs, name, input, request); }
  catch (error) {
    const result = { ok: false as const, error: toFailure(error) };
    report(result);
    return result;
  }
  const result = await game.call(name, input, request, seen);
  failed = result.ok ? undefined : { name, input, request };
  // A pending handoff can fail before the action and also be its return value.
  report(handoffFailure ?? result);
  handoffFailure = undefined;
  if (result.ok && name === "propose@1/propose") {
    const { add, note } = result.value as Proposal;
    const cards = proposalCards(add, describePlugins(packs, args.language), args.language);
    if (cards.length) {
      for (const block of cards) print(game, { plugin: "", block });
      pending = add;
      out(`1. ${t("confirm")}  2. ${t("cancel")}\n> `);
    } else out(`${note}\n`);
  }
  return result;
}

/** Ctrl+C stops an answer or auto-advance that is running; when idle, it leaves. */
let busy = false;
let autoStop = false;
process.on("SIGINT", () => {
  if (!busy) process.exit();
  autoStop = true;
  game.stop();
});

async function runSlashCommand(line: string): Promise<"skip" | "refresh"> {
  if (line === "/help" || line === "/?") {
    out(`\n${t("cli.help")}\n`);
    return "skip";
  }
  if (line === "/status") {
    const all = await renderViews(game, args.language);
    const statusFilter = (v: { place: Place; block: ReadableBlock }) => (v.place === "status" || v.place === "panel") && v.block.type !== "sound";
    if (!all.some(statusFilter)) out(`\n${t("cli.no_status")}\n`);
    else printTerminalViews(all, { showHeaders: false, collapseLong: false, display: displayPack, filter: statusFilter });
    return "skip";
  }
  if (line === "/view") {
    const all = (await renderViews(game, args.language)).filter((v) => v.block.type !== "sound");
    printTerminalViews(all, { showHeaders: true, collapseLong: false, display: displayPack });
    return "skip";
  }
  if (line === "/screen" || line.startsWith("/screen ")) {
    const rawTail = line.slice(7).trim();
    if (rawTail && !/^\d+$/.test(rawTail)) {
      out(`${t("invalid_input")}\n`);
      return "skip";
    }
    const tail = rawTail ? Math.min(100, Number(rawTail)) : 5;
    const snap = await buildScreenSnapshot(game, program, { language: args.language, tail });
    const header = snap.world ? `${snap.world.title} (${snap.game}, step #${snap.seen})` : `${snap.game} (step #${snap.seen})`;
    out(`\n${header}\n`);
    for (const s of snap.steps) {
      if (s.said) out(`\n> ${s.said}\n`);
      for (const shown of s.shows) out(`\n${formatBlockForTerminal(shown.block).lines.join("\n")}\n`);
    }
    if (snap.steps.length > 0 && snap.views.length > 0) out("\n");
    printTerminalViews(snap.views.filter((v) => v.block.type !== "sound"), { showHeaders: true, collapseLong: true, collapseLabel: replCollapseLabel, display: displayPack });
    return "skip";
  }
  if (line === "/inspect" || line.startsWith("/inspect ")) {
    const filter = line.slice(8).trim();
    const list = filter ? game.methods().filter((m) => m.name.includes(filter)) : game.methods();
    if (!list.length) out(`\n${t("cli.no_methods")}\n`);
    for (const m of list) {
      out(`\n${m.name} (${m.effect}, ${m.plugin})${m.conflict ? ` [CONFLICT: ${m.conflict.join(", ")}]` : ""}${m.description ? ` - ${m.description}` : ""}`);
      if (filter && m.name === filter) out(`\n  input: ${JSON.stringify(m.input)}`);
    }
    out("\n");
    return "skip";
  }
  if (line.startsWith("/call ")) {
    const match = /^\/call\s+(\S+)(?:\s+([\s\S]+))?$/.exec(line);
    if (!match || !match[1]!.includes("/")) {
      out(`${t("invalid_input")}\n`);
      return "skip";
    }
    const targetName = match[1]!;
    const isRead = game.methods().find((m) => m.name === targetName)?.effect === "read";
    let input: Json = defaultCallInput(game, targetName);
    if (match[2] !== undefined) {
      try {
        input = parseKeyValueInput(game, targetName, splitShellLikeArgs(match[2])) ?? (JSON.parse(match[2]) as Json);
      } catch {
        out(`${t("invalid_input")}\n`);
        return "skip";
      }
    }
    if (isRead) {
      const res = await game.call(targetName, input);
      if (!res.ok) report(res);
      else if (res.value !== null && res.value !== undefined) out(`\n${JSON.stringify(res.value, null, 2)}\n`);
      return "skip";
    }
    const res = await call(targetName, input);
    if (res.ok && res.value !== null && res.value !== undefined) out(`\n${JSON.stringify(res.value, null, 2)}\n`);
    return "refresh";
  }
  if (line.startsWith("/add ")) {
    if (!game.canChange()) out(`${t("not_allowed")}\n`);
    else if (hasModel) await call("propose@1/propose", { text: line.slice(5) });
    else out(`${modelConfigError ? `! ${modelConfigError}` : t("no_model")}\n`);
    return "refresh";
  }
  if (line === "/set") {
    const on = game.plugins().filter((p) => p.on).map((p) => p.id);
    const current = activePlayerSettings(game, on, packs);
    if (!current) out(`\n${t("cli.no_settings")}\n`);
    else {
      out("\n");
      for (const [pluginId, fields] of Object.entries(current)) {
        for (const [k, v] of Object.entries(fields)) out(`${pluginId} ${k} = ${JSON.stringify(v)}\n`);
      }
    }
    return "skip";
  }
  if (line.startsWith("/set ")) {
    const match = /^\/set\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) {
      out(`${t("invalid_input")}\n`);
      return "skip";
    }
    let value: Json = match[3]!;
    try { value = JSON.parse(match[3]!); } catch {}
    await call("kernel@1/change", { set: { [match[1]!]: { [match[2]!]: value } } });
    if (!failed) out(`\n${t("updated", { names: `${match[1]!}.${match[2]!}` })}\n`);
    return "refresh";
  }
  if (/^\/(?:roll|r)(?:\s|$)/.test(line)) {
    const rest = line.replace(/^\/(?:roll|r)\b/, "").trim();
    const match = rest ? /^(\S+)(?:\s+(.+))?$/.exec(rest) : undefined;
    const res = await game.call("check@1/roll", { dice: match?.[1] ?? "1d20", label: match?.[2]?.trim() ?? "" });
    if (!res.ok) report(res);
    else {
      const r = res.value as { dice: string; rolls: number[]; kept: number[]; total: number };
      out(`\n[${match?.[2]?.trim() || r.dice}] ${r.total} (${r.rolls.join(", ")})\n`);
    }
    return "refresh";
  }
  if (line === "/time") {
    const res = await game.call("time@1/now", null);
    if (!res.ok) report(res);
    else {
      const info = res.value as { formatted: string; rule?: string };
      out(`\n${info.formatted}${info.rule ? ` | ${info.rule}` : ""}\n`);
    }
    return "refresh";
  }
  if (line === "/search" || line.startsWith("/search ")) {
    const query = line.slice(7).trim();
    const res = await game.call("history@1/search", { query, limit: 10, cursor: 0 });
    if (!res.ok) { report(res); return "refresh"; }
    const data = res.value as { totalTurns: number; episodes: { from: number; until: number; text: string }[]; totalHits: number; hits: { turn: number; snippet: string }[] };
    if (!query) {
      out(`\n${t("cli.search_summary", { turns: data.totalTurns, episodes: data.episodes.length })}\n`);
      for (const ep of data.episodes) out(`- Turns ${ep.from + 1}-${ep.until}: ${ep.text.replace(/\s+/g, " ")}\n`);
    } else if (data.hits.length === 0) out(`\n${t("cli.no_matches")}\n`);
    else {
      out(`\n${t("cli.search_matches", { count: data.totalHits })}\n`);
      for (const hit of data.hits) out(`#${hit.turn + 1}: ${hit.snippet}\n`);
    }
    return "refresh";
  }
  if (line === "/expand" || line.startsWith("/expand ")) {
    const match = /^\/expand\s+(\d+)(?:\s+(\d+))?$/.exec(line);
    if (!match) { out(`${t("invalid_input")}\n`); return "refresh"; }
    const from = Math.max(0, Number(match[1]) - 1);
    const until = match[2] ? Math.max(from + 1, Number(match[2])) : from + 1;
    const res = await game.call("history@1/expand", { from, until });
    if (!res.ok) report(res);
    else {
      const data = res.value as { turns: { turn: number; player?: string; story: string }[] };
      for (const item of data.turns) out(`\n--- #${item.turn + 1} ---\n${item.player ? `> ${item.player}\n` : ""}${item.story}\n`);
    }
    return "refresh";
  }
  if (line === "/form" || line.startsWith("/form ")) {
    const match = /^\/form\s+(\d+)(?:\s+(.*))?$/.exec(line);
    const target = match ? forms[Number(match[1]) - 1] : undefined;
    const parsed = target ? parseFormArgs(target, match?.[2] ?? "") : null;
    if (!target || !parsed) {
      out(`${t("invalid_input")}${lastFormReason ? ` (${lastFormReason})` : ""}\n`);
      return "skip";
    }
    await call(target.call, formPayload(target, parsed));
    return "refresh";
  }
  if (line === "/auto" || line.startsWith("/auto ")) {
    const rawCount = line === "/auto" ? "3" : line.slice(6).trim();
    const count = /^\d+$/.test(rawCount) ? Number(rawCount) : 0;
    if (count < 1 || count > 20) { out(`${t("invalid_input")}\n`); return "refresh"; }
    const mainId = game.steps()[0]?.changes.find((c) => c.plugin === "kernel" && c.key === "main")?.value as string | undefined;
    autoStop = false;
    for (let i = 0; i < count && !autoStop; i++) {
      if (!game.canChange()) break;
      const views = await game.views();
      if (autoStop || !game.canChange() || views.some((v) => v.place === "focus" && (v.block.type === "choices" || v.block.type === "form"))) break;
      const repeat = views
        .filter((v) => v.place === "ideas" && v.plugin === mainId && v.block.type === "choices")
        .flatMap((v) => (v.block.type === "choices" ? v.block.options : []))
        .find((option) => option.repeat && option.call === "main@1/respond");
      if (!repeat) {
        if (i === 0) out(`${t("not_allowed")}\n`);
        break;
      }
      await call(repeat.call, repeat.input);
      if (failed || autoStop || !game.canChange()) break;
    }
    return "refresh";
  }
  if (line === "/undo") {
    if (!game.canUndo()) out(`\n${t("nothing_to_undo")}\n`);
    else {
      await call("kernel@1/undo", null);
      if (!failed) out(`\n${t("undone")}\n`);
    }
    return "refresh";
  }
  if (line === "/fork" || line.startsWith("/fork ")) {
    const rest = line.slice(5).trim();
    if (rest && !/^\d+$/.test(rest)) { out(`${t("invalid_input")}\n`); return "refresh"; }
    try {
      const forked = await forkGame(kernel, packs, game.id, { ...(rest ? { step: Number(rest) } : {}), assets: program.assets });
      out(`\n--game ${forked.id}\n`);
    } catch (error) {
      report({ ok: false, error: toFailure(error) });
    }
    return "refresh";
  }
  if (line === "/retry") {
    if (failed) await call(failed.name, failed.input, failed.request);
    else report(await game.resume());
    return "refresh";
  }
  const cmd = line.split(/\s+/)[0]!;
  out(`\n! ${t("cli.unknown_cmd", { cmd })}\n`);
  return "skip";
}

const rl = createInterface({ input: process.stdin });
try {
for await (const raw of rl) {
  busy = true;
  let skipViews = false;
  const line = raw.trim();
  if (line === "/quit") break;
  if (pending) {
    const add = pending;
    pending = undefined;
    if (line === "1") await call("kernel@1/change", { add });
  } else if (line.startsWith("/")) {
    skipViews = (await runSlashCommand(line)) === "skip";
  } else if (focusForm && (line === "" || parseFormArgs(focusForm, line) !== null)) {
    const parsed = parseFormArgs(focusForm, line);
    if (parsed) await call(focusForm.call, formPayload(focusForm, parsed));
    else {
      skipViews = true;
      out(`${t("invalid_input")}${lastFormReason ? ` (${lastFormReason})` : ""}\n`);
    }
  } else if (line) {
    const option = /^\d+$/.test(line) ? options[Number(line) - 1] : undefined;
    await (option ? call(option.call, option.input) : call("main@1/respond", { text: line }));
  }
  busy = false;
  if (!pending) {
    if (skipViews) out("\n> ");
    else await printViews(game);
  }
}
} finally {
  rl.close();
}
} finally {
  await program.close();
}
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  runPlay().catch((error) => reportCliFailure(error, process.argv.includes("--json")));
}
