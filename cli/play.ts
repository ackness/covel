import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { toFailure, translate, type Game, type Json, type ReadableBlock, type Result, type Shown } from "#kernel";
import { createProgram, forkGame, formPayload, freshId, loadWorld, packHelp, programOptions, restore, saidIn, save, trySolveForm, type ReadableForm } from "./program.ts";
import type { Proposal } from "#contracts/propose";
import { proposalCards } from "../web/shared/format.ts";
import { applyGameplaySelection, conflictsWithCharacter, shouldAutoEnablePersona } from "./gameplay.ts";
import { describePlugins } from "./packs.ts";
import { readTexts } from "./texts.ts";

const { values: args } = parseArgs({
  options: {
    ...programOptions,
    game: { type: "string", default: "default" },
    save: { type: "string" },
    restore: { type: "string" },
    help: { type: "boolean" },
    demo: { type: "boolean" },
    new: { type: "boolean", default: false },
    with: { type: "string", multiple: true },
    gameplay: { type: "string" },
    plugins: { type: "string", multiple: true },
    without: { type: "string", multiple: true },
    "persona-name": { type: "string" },
    persona: { type: "string" },
    world: { type: "string", default: "mistport" },
    language: { type: "string", default: Intl.DateTimeFormat().resolvedOptions().locale },
  },
});
if (args.help) {
  console.log(`Usage: node cli/play.ts [options]
  --world <id|folder>  Start in this world (default mistport)
  --with <id|folder>   Add an extension at the start (repeatable)
  --gameplay <pack>    Start with a named gameplay pack (story, tabletop-rpg, visual-novel, chronicle, minimal, ensemble, gm, spectator)
  --plugins <ids>      Override enabled plugins (comma-separated or repeatable)
  --without <ids>      Remove plugins from the starting set (comma-separated or repeatable)
  --persona-name <n>   Set player character name for worlds without character creation
  --persona <text>     Set player persona description for worlds without character creation
  --game <name>        Open or create a named game (default "default")
  --save <file>        Write this game to a new file and exit
  --restore <file>     Play a new copy of a saved game
  --new                Start a fresh game with a generated name
  --language <tag>     Choose the reader's language and the language of a new game
  --demo               Use fixed answers and ignore model configuration
  --models <file>      Read model configuration from this file
  --debug <file>       Append calls to this private JSONL log
${packHelp}`);
  process.exit(0);
}
const texts = readTexts(join(import.meta.dirname, "texts"));
const t = (key: string) => translate(texts, args.language, key) ?? key;

const out = (text: string) => process.stdout.write(stripVTControlCharacters(text));
let options: Extract<ReadableBlock, { type: "choices" }>["options"] = [];
let forms: ReadableForm[] = [];
let focusForm: ReadableForm | undefined;
let previewed = "";

const FORM_PAIR = /(?:"([^"]+)"|'([^']+)'|([^\s=]+))=(?:"([^"]*)"|'([^']*)'|(\S*))/g;
function validFormValues(form: ReadableForm, values: Record<string, Json>): boolean {
  const costs = form.budget?.costs;
  let spent = 0;
  for (const f of form.fields) {
    const v = values[f.name];
    if (f.kind === "number") {
      const base = f.base ?? f.min;
      if (typeof v !== "number" || !Number.isInteger(v) || v < f.min || v > f.max || (v - f.min) % f.step !== 0) return false;
      if (costs) { if (v < base || v - base >= costs.length) return false; spent += costs[v - base]!; } else if (form.budget) spent += v - base;
    } else if (f.kind === "select" ? typeof v !== "string" || !f.options.some((o) => o.value === v) : typeof v !== "string") return false;
  }
  return !form.budget || (spent <= form.budget.total && (!form.budget.exact || spent === form.budget.total));
}
function parseFormArgs(form: ReadableForm, text: string): Record<string, Json> | null {
  const trimmed = text.trim(), values: Record<string, Json> = Object.fromEntries(form.fields.map((f) => [f.name, f.value]));
  if (!trimmed) return validFormValues(form, values) ? values : null;
  if (trimmed.toLowerCase() === "auto") { const s = trySolveForm(form); return s && validFormValues(form, s) ? s : null; }
  const byName = new Map(form.fields.map((f) => [f.name, f]));
  let matched = 0;
  for (const [, k1, k2, kb, q1, q2, bare] of trimmed.matchAll(FORM_PAIR)) {
    const field = byName.get((k1 ?? k2 ?? kb)!), rawVal = q1 ?? q2 ?? bare ?? "";
    if (!field || (field.kind === "number" && !/^-?\d+$/.test(rawVal))) return null;
    values[field.name] = field.kind === "number" ? Number(rawVal) : rawVal; matched++;
  }
  return matched > 0 && trimmed.replace(FORM_PAIR, "").trim() === "" && validFormValues(form, values) ? values : null;
}

function printForm(block: ReadableForm, idx: number, isFocus: boolean): void {
  const key = (n: string) => (/\s/.test(n) ? JSON.stringify(n) : n);
  const desc = block.fields.map((f) => {
    const head = f.label && f.label !== f.name ? `${key(f.name)}(${f.label})` : key(f.name);
    if (f.kind === "number") return `${head}=${f.value}[${f.min}..${f.max}${f.step > 1 ? ` step ${f.step}` : ""}]`;
    return f.kind === "select" ? `${head}=${f.value}{${f.options.map((o) => (o.label === o.value ? o.value : `${o.value}:${o.label}`)).join("|")}}` : `${head}=${JSON.stringify(f.value)}`;
  }).join(" ");
  const budget = block.budget ? `[budget ${block.budget.total}${block.budget.exact ? " exact" : " max"}] ` : "";
  out(`\n[F${idx}] ${block.title ? `[${block.title}] ` : ""}${budget}${desc} -> ${block.submit}${isFocus ? ` (${block.budget ? "auto | " : ""}key=val | Enter)` : ""}\n`);
}

function print(game: Game, shown: Shown, silent = false): void {
  const block = game.render(shown, args.language);
  if (block.type === "choices") {
    const taken = options.length; // Several lists can be open at once.
    options.push(...block.options);
    if (!silent) block.options.forEach(({ label, description }, index) => {
      out(`${taken + index + 1}. ${label}${description ? " - " + description : ""}\n`);
    });
    return;
  }
  if (silent) return;
  if (block.type === "text") out(`\n${block.text}\n`);
  else if (block.type === "card") {
    const m = block.media;
    const mediaNote = m ? `[${m.kind}: ${m.title ?? m.alt ?? m.src}${m.kind === "web" && (m.title || m.alt) ? ` (${m.src})` : ""}]` : "";
    out(`\n[${block.title}] ${[...(block.text ? [block.text] : []), ...(mediaNote ? [mediaNote] : []), ...block.rows.map(({ name, value }) => `${name} ${value}`)].join(" | ")}\n`);
  }
}

let panel = "";
async function printViews(game: Game): Promise<void> {
  options = [];
  forms = [];
  focusForm = undefined;
  const views = await game.views();
  const before = panel;
  const side = (place: string) => place === "status" || place === "panel";
  const offsets = views.map((v, i) => (v.block.type === "choices" ? `${i}:${v.place}:${v.block.options.length}` : v.block.type === "form" ? `f${i}:${v.place}` : "")).filter(Boolean).join(",");
  panel = `${offsets}|${JSON.stringify(views.filter((view) => side(view.place) && view.block.type !== "sound"))}`;
  for (const shown of views) {
    if (shown.place === "scene") continue;
    const showNow = !side(shown.place) || panel !== before;
    if (shown.block.type === "form") {
      const rendered = game.render(shown, args.language) as ReadableForm;
      forms.push(rendered);
      if (shown.place === "focus" && !focusForm) focusForm = rendered;
      if (showNow) printForm(rendered, forms.length, shown.place === "focus");
    } else print(game, shown, !showNow);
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
  program = await createProgram({ ...args, models: args.demo || args.save ? undefined : args.models });
} catch (error) {
  if (toFailure(error).code === "v1_save") (console.error(t("v1_save")), process.exit(1));
  throw error;
}
const { kernel, hasModel, modelConfigError, packs } = program;

if (args.save) {
  try {
    const data = await save(kernel, args.game);
    await writeFile(args.save, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    console.log(t("save_warning"));
  } catch (error) {
    console.error(t(toFailure(error).code === "not_found" ? "not_found" : "save_failed"));
    process.exit(1);
  }
  process.exit(0);
}

async function start(): Promise<Game> {
  if (args.restore) {
    try {
      const game = await restore(kernel, packs, JSON.parse(await readFile(args.restore, "utf8")));
      out(`--game ${game.id}\n`);
      return game;
    } catch (error) {
      const { code } = toFailure(error);
      console.error(t(code === "internal" ? "invalid_save" : code));
      process.exit(1);
    }
  }
  if (!args.new) {
    try {
      return await kernel.open(args.game);
    } catch (error) {
      if (toFailure(error).code !== "not_found") throw error;
    }
  }
  const folder = (name: string) => packs.worlds.get(name)?.folder ?? name;
  const splitList = (items?: string[]) => items?.flatMap((s) => s.split(",").map((x) => x.trim()).filter(Boolean));
  const { title, start: loaded } = await loadWorld(folder(args.world), args.language, args.with?.map(folder), packs);
  const start = applyGameplaySelection(loaded, packs, {
    gameplay: args.gameplay,
    plugins: splitList(args.plugins),
    without: splitList(args.without),
  });
  const personaName = args["persona-name"]?.trim() ?? "";
  const personaText = args.persona?.trim() ?? "";
  const persona = personaName || personaText ? { name: personaName, text: personaText } : undefined;
  const active = new Set([...start.plugins, ...start.with.flatMap((w) => w.on)]);
  const autoPersona = shouldAutoEnablePersona(persona, active, packs);
  const withEntries =
    persona && (autoPersona || (active.has("official.persona") && !conflictsWithCharacter("official.persona", active)))
      ? [...start.with, { on: autoPersona ? ["official.persona"] : [], add: {}, set: { "official.persona": persona } }]
      : start.with;
  const id = args.new ? await freshId(kernel, basename(args.world)) : args.game;
  out(`${title} (--game ${id})\n`);
  return kernel.create({ id, ...start, with: withEntries });
}

const game = await start();
if (modelConfigError) out(`! ${modelConfigError}\n`);
else if (!hasModel) out(`${t("no_model")}\n`);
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
    out(event.text);
    return;
  }
  if (event.type === "failed") {
    autoStop = true;
    handoffFailure = { ok: false, error: event.error };
    return;
  }
  if (event.type === "reloaded") return printStory(); // Somebody else played on, or went back.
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
async function call(name: string, input: Json, request: string = crypto.randomUUID()): Promise<void> {
  const result = await game.call(name, input, request);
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
}

/** Ctrl+C stops an answer or auto-advance that is running; when idle, it leaves. */
let busy = false;
let autoStop = false;
process.on("SIGINT", () => {
  if (!busy) process.exit();
  autoStop = true;
  game.stop();
});

for await (const raw of createInterface({ input: process.stdin })) {
  busy = true;
  const line = raw.trim();
  if (line === "/quit") break;
  if (pending) {
    const add = pending;
    pending = undefined;
    if (line === "1") await call("kernel@1/change", { add });
  } else if (line.startsWith("/add ")) {
    if (!game.canChange()) out(`${t("not_allowed")}\n`);
    else if (hasModel) await call("propose@1/propose", { text: line.slice(5) });
    else out(`${modelConfigError ? `! ${modelConfigError}` : t("no_model")}\n`);
  } else if (line === "/set" || line.startsWith("/set ")) {
    const match = /^\/set\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) out(`${t("invalid_input")}\n`);
    else {
      let value: Json = match[3]!;
      try { value = JSON.parse(match[3]!); } catch {}
      await call("kernel@1/change", { set: { [match[1]!]: { [match[2]!]: value } } });
    }
  } else if (/^\/(?:roll|r)(?:\s|$)/.test(line)) {
    const rest = line.replace(/^\/(?:roll|r)\b/, "").trim();
    const match = rest ? /^(\S+)(?:\s+(.+))?$/.exec(rest) : undefined;
    const dice = match?.[1] ?? "1d20";
    const label = match?.[2]?.trim() ?? "";
    const res = await game.call("check@1/roll", { dice, label });
    if (res.ok) {
      const r = res.value as { dice: string; rolls: number[]; kept: number[]; total: number };
      out(`\n[${label || r.dice}] ${r.total} (${r.rolls.join(", ")})\n`);
    } else report(res);
  } else if (line === "/time") {
    const res = await game.call("time@1/now", null);
    if (res.ok) {
      const info = res.value as { formatted: string; rule?: string };
      out(`\n${info.formatted}${info.rule ? ` | ${info.rule}` : ""}\n`);
    } else report(res);
  } else if (line === "/search" || line.startsWith("/search ")) {
    const query = line.slice(7).trim();
    const res = await game.call("history@1/search", { query, limit: 10, cursor: 0 });
    if (res.ok) {
      const data = res.value as { totalTurns: number; episodes: { from: number; until: number; text: string }[]; totalHits: number; hits: { turn: number; snippet: string }[] };
      if (!query) {
        out(`\n[${data.totalTurns} turns, ${data.episodes.length} episodes]\n`);
        for (const ep of data.episodes) out(`- Turns ${ep.from + 1}-${ep.until}: ${ep.text.replace(/\s+/g, " ")}\n`);
      } else if (data.hits.length === 0) out("\n(no matches)\n");
      else {
        out(`\n[${data.totalHits} matches]\n`);
        for (const hit of data.hits) out(`#${hit.turn + 1}: ${hit.snippet}\n`);
      }
    } else report(res);
  } else if (line === "/expand" || line.startsWith("/expand ")) {
    const match = /^\/expand\s+(\d+)(?:\s+(\d+))?$/.exec(line);
    if (!match) out(`${t("invalid_input")}\n`);
    else {
      const from = Math.max(0, Number(match[1]) - 1);
      const until = match[2] ? Math.max(from + 1, Number(match[2])) : from + 1;
      const res = await game.call("history@1/expand", { from, until });
      if (res.ok) {
        const data = res.value as { turns: { turn: number; player?: string; story: string }[] };
        for (const item of data.turns) out(`\n--- #${item.turn + 1} ---\n${item.player ? `> ${item.player}\n` : ""}${item.story}\n`);
      } else report(res);
    }
  } else if (line === "/form" || line.startsWith("/form ")) {
    const match = /^\/form\s+(\d+)(?:\s+(.*))?$/.exec(line);
    const target = match ? forms[Number(match[1]) - 1] : undefined;
    const parsed = target ? parseFormArgs(target, match?.[2] ?? "") : null;
    if (!target || !parsed) out(`${t("invalid_input")}\n`);
    else await call(target.call, formPayload(target, parsed));
  } else if (line === "/auto" || line.startsWith("/auto ")) {
    const rawCount = line === "/auto" ? "3" : line.slice(6).trim();
    const count = /^\d+$/.test(rawCount) ? Number(rawCount) : 0;
    if (count < 1 || count > 20) out(`${t("invalid_input")}\n`);
    else {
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
    }
  } else if (line === "/undo") {
    if (!game.canUndo()) out(`\n${t("nothing_to_undo")}\n`);
    else {
      await call("kernel@1/undo", null);
      if (!failed) out(`\n${t("undone")}\n`);
    }
  } else if (line === "/fork" || line.startsWith("/fork ")) {
    const rest = line.slice(5).trim();
    if (rest && !/^\d+$/.test(rest)) out(`${t("invalid_input")}\n`);
    else {
      try {
        const forked = await forkGame(kernel, packs, game.id, { ...(rest ? { step: Number(rest) } : {}), assets: program.assets });
        out(`\n--game ${forked.id}\n`);
      } catch (error) {
        report({ ok: false, error: toFailure(error) });
      }
    }
  } else if (line === "/retry") {
    if (failed) await call(failed.name, failed.input, failed.request);
    else report(await game.resume());
  } else if (focusForm && (line === "" || parseFormArgs(focusForm, line) !== null)) {
    const parsed = parseFormArgs(focusForm, line);
    if (parsed) await call(focusForm.call, formPayload(focusForm, parsed));
    else out(`${t("invalid_input")}\n`);
  } else if (line) {
    const option = /^\d+$/.test(line) ? options[Number(line) - 1] : undefined;
    await (option ? call(option.call, option.input) : call("main@1/respond", { text: line }));
  }
  busy = false;
  if (!pending) await printViews(game);
}
