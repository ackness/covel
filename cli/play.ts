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
const texts = readTexts(join(import.meta.dirname, "texts"));
const t = (key: string, values?: Record<string, string | number>) => translate(texts, args.language, key, values) ?? key;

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
${packHelp.replace(/^  (--\S+(?: <\w+>)?)\s+/gm, (_, flag: string) => `  ${flag.padEnd(21)}`)}

${t("cli_help")}`);
  process.exit(0);
}

const out = (text: string) => process.stdout.write(stripVTControlCharacters(text));
const isStderrTty = Boolean(process.stderr.isTTY);
let statusShown = false;
const clearStatus = () => {
  if (!statusShown) return;
  process.stderr.write("\r\x1b[2K");
  statusShown = false;
};
const showStatus = (phase: string) => {
  if (!isStderrTty) return;
  const label = translate(texts, args.language, phase) ?? phase;
  process.stderr.write(`\r\x1b[2K\x1b[2m[${label}]\x1b[0m`);
  statusShown = true;
};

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

function printCard(block: Extract<ReadableBlock, { type: "card" }>, collapseLong = false): void {
  const m = block.media;
  const mediaNote = m ? `[${m.kind}: ${m.title ?? m.alt ?? m.src}${m.kind === "web" && (m.title || m.alt) ? ` (${m.src})` : ""}]` : "";
  const rowPairs = block.rows.map(({ name, value }) => `${name} ${value}`);
  if (collapseLong && block.text && block.text.length > 280) {
    const summary = [...(mediaNote ? [mediaNote] : []), ...rowPairs, t("cli_card_collapsed", { count: block.text.length })];
    out(`\n[${block.title}] ${summary.join(" | ")}\n`);
    return;
  }
  const displayWidth = (s: string) => s.replace(/[^\x00-\x7F]/g, "xx").length;
  const hasLongRows = block.rows.length > 1 && (displayWidth(rowPairs.join(" | ")) > 100 || rowPairs.some((r) => displayWidth(r) > 70 || r.includes("\n")));
  const hasMultiText = Boolean(block.text?.includes("\n"));
  if (hasLongRows || hasMultiText) {
    const header = [...(mediaNote ? [mediaNote] : []), ...(hasLongRows ? [] : rowPairs)];
    out(`\n[${block.title}]${header.length ? ` ${header.join(" | ")}` : ""}\n`);
    if (block.text) out(`${block.text.split("\n").map((l) => (l ? `  ${l}` : "")).join("\n")}\n`);
    if (hasLongRows) for (const { name, value } of block.rows) out(`  - ${name}: ${value}\n`);
    return;
  }
  out(`\n[${block.title}] ${[...(block.text ? [block.text] : []), ...(mediaNote ? [mediaNote] : []), ...rowPairs].join(" | ")}\n`);
}

function print(game: Game, shown: Shown, silent = false, collapseLong = false): void {
  const block = game.render(shown, args.language);
  if (block.type === "choices") {
    const taken = options.length; // Several lists can be open at once.
    options.push(...block.options);
    if (!silent) {
      if (taken === 0) out("\n");
      block.options.forEach(({ label, description }, index) => {
        out(`${taken + index + 1}. ${label}${description ? " - " + description : ""}\n`);
      });
    }
    return;
  }
  if (silent) return;
  if (block.type === "text") out(`\n${block.text}\n`);
  else if (block.type === "card") printCard(block, collapseLong);
}

const seenSide = new Map<string, string>();
const isSide = (place: string) => place === "status" || place === "panel";

async function printViews(game: Game, opts: { forceSide?: boolean; skipIdeas?: boolean; prompt?: boolean } = {}): Promise<void> {
  clearStatus();
  const views = await game.views();
  const sideInfo: typeof views = [];
  const focusViews: typeof views = [];
  const actionViews: typeof views = [];
  for (const shown of views) {
    if (shown.place === "scene" || shown.block.type === "sound") continue;
    if (shown.place === "focus") focusViews.push(shown);
    else if (isSide(shown.place) && shown.block.type !== "choices" && shown.block.type !== "form") sideInfo.push(shown);
    else actionViews.push(shown);
  }
  const counts = new Map<string, number>();
  const activeKeys = new Set<string>();
  let printedSide = 0;
  for (const shown of sideInfo) {
    const base = `${shown.plugin}:${shown.place}`;
    const idx = counts.get(base) ?? 0;
    counts.set(base, idx + 1);
    const key = `${base}:${idx}`;
    const rendered = JSON.stringify(game.render(shown, args.language));
    activeKeys.add(key);
    const changed = seenSide.get(key) !== rendered;
    seenSide.set(key, rendered);
    if (opts.forceSide || changed) {
      print(game, shown, false, !opts.forceSide);
      printedSide++;
    }
  }
  for (const key of seenSide.keys()) if (!activeKeys.has(key)) seenSide.delete(key);
  if (opts.forceSide && printedSide === 0) out(`\n${t("cli_status_empty")}\n`);

  if (!opts.skipIdeas) {
    options = [];
    forms = [];
    focusForm = undefined;
    for (const shown of [...focusViews, ...actionViews]) {
      if (shown.block.type === "form") {
        const rendered = game.render(shown, args.language) as ReadableForm;
        forms.push(rendered);
        if (shown.place === "focus" && !focusForm) focusForm = rendered;
        printForm(rendered, forms.length, shown.place === "focus");
      } else print(game, shown, false, false);
    }
  }
  if (opts.prompt !== false) out("\n> ");
}

function report(result: Result | undefined): void {
  clearStatus();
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
      const { code, message } = toFailure(error);
      const label = t(code === "internal" ? "invalid_save" : code);
      console.error(code === "missing_pack" && message ? `${label} (${message})` : label);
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
out(`${t("cli_hint")}\n`);
const MAX_REOPEN_STEPS = 6;
function printStory(): void {
  const visible = game.steps().filter((step) => Boolean(saidIn(step)) || step.shows.some((s) => s.block.type !== "sound"));
  const hidden = Math.max(0, visible.length - MAX_REOPEN_STEPS);
  if (hidden > 0) out(`\n${t("cli_earlier_hidden", { count: hidden })}\n`);
  for (const step of visible.slice(hidden)) {
    const said = saidIn(step);
    if (said) out(`\n> ${said}\n`);
    for (const shown of step.shows) print(game, shown);
  }
}
function storedSettings(): Record<string, Record<string, Json>> {
  const steps = game.steps();
  for (let i = steps.length - 1; i >= 0; i--) {
    const hit = steps[i]!.changes.find((c) => c.plugin === "kernel" && c.key === "settings");
    if (hit) return hit.value as Record<string, Record<string, Json>>;
  }
  return {};
}
function printEditableSettings(): void {
  const active = new Set(game.plugins().filter((p) => p.on).map((p) => p.id));
  const current = storedSettings();
  const entries = describePlugins(packs, args.language).filter((p) => active.has(p.id) && p.playerSettings?.properties);
  if (entries.length === 0) {
    out(`\n${t("cli_set_empty")}\n`);
    return;
  }
  for (const plugin of entries) {
    out(`\n${plugin.id}:\n`);
    const cur = current[plugin.id] ?? {};
    for (const [key, prop] of Object.entries(plugin.playerSettings!.properties!)) {
      const val = Object.hasOwn(cur, key) ? cur[key] : prop.default;
      const hint = prop.enum ? ` (${prop.enum.join("|")})` : prop.type === "boolean" ? " (true|false)" : prop.minimum !== undefined || prop.maximum !== undefined ? ` [${prop.minimum ?? ""}..${prop.maximum ?? ""}]` : "";
      out(`  ${key} = ${JSON.stringify(val ?? null)}${hint}\n`);
    }
  }
}
let handoffFailure: Result | undefined;
printStory();
game.subscribe((event) => {
  if (event.type === "event") {
    if (event.kind === "narration" && typeof event.data === "string") showStatus(event.data);
    return;
  }
  if (event.type === "preview") {
    clearStatus();
    if (!previewed) out("\n");
    previewed += event.text;
    out(event.text);
    return;
  }
  clearStatus();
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
async function call(name: string, input: Json, request: string = crypto.randomUUID()): Promise<boolean> {
  const result = await game.call(name, input, request);
  failed = result.ok ? undefined : { name, input, request };
  // A pending handoff can fail before the action and also be its return value.
  const outcome = handoffFailure ?? result;
  report(outcome);
  handoffFailure = undefined;
  if (result.ok && name === "propose@1/propose") {
    const { add, note } = result.value as Proposal;
    const cards = proposalCards(add, describePlugins(packs, args.language), args.language);
    if (cards.length) {
      for (const block of cards) print(game, { plugin: "", block });
      pending = add;
      out(`\n1. ${t("confirm")}  2. ${t("cancel")}\n> `);
    } else out(`\n${note}\n`);
  }
  return outcome.ok;
}

/** Ctrl+C stops an answer or auto-advance that is running; when idle, it leaves. */
let busy = false;
let autoStop = false;
const rl = createInterface({ input: process.stdin });
process.on("SIGINT", () => {
  if (!busy) {
    clearStatus();
    rl.close();
    void program.close().finally(() => process.exit(0));
    return;
  }
  autoStop = true;
  game.stop();
});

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
  } else if (line === "/help") {
    out(`\n${t("cli_help")}\n`);
    skipViews = true;
  } else if (line === "/status" || line === "/panel") {
    await printViews(game, { forceSide: true, skipIdeas: true, prompt: false });
    skipViews = true;
  } else if (line.startsWith("/add ")) {
    if (!game.canChange()) out(`${t("not_allowed")}\n`);
    else if (hasModel) await call("propose@1/propose", { text: line.slice(5) });
    else out(`${modelConfigError ? `! ${modelConfigError}` : t("no_model")}\n`);
  } else if (line === "/set") {
    printEditableSettings();
    skipViews = true;
  } else if (line.startsWith("/set ")) {
    const match = /^\/set\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) out(`${t("invalid_input")}\n`);
    else {
      let value: Json = match[3]!;
      try { value = JSON.parse(match[3]!); } catch {}
      if (await call("kernel@1/change", { set: { [match[1]!]: { [match[2]!]: value } } })) {
        out(`\n${t("cli_set_saved", { names: `${match[1]!}.${match[2]!} = ${JSON.stringify(value)}` })}\n`);
      }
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
    skipViews = true;
  } else if (line === "/time") {
    const res = await game.call("time@1/now", null);
    if (res.ok) {
      const info = res.value as { formatted: string; rule?: string };
      out(`\n${info.formatted}${info.rule ? ` | ${info.rule}` : ""}\n`);
    } else report(res);
    skipViews = true;
  } else if (line === "/search" || line.startsWith("/search ")) {
    const query = line.slice(7).trim();
    const res = await game.call("history@1/search", { query, limit: 10, cursor: 0 });
    if (res.ok) {
      const data = res.value as { totalTurns: number; episodes: { from: number; until: number; text: string }[]; totalHits: number; hits: { turn: number; snippet: string }[] };
      if (!query) {
        out(`\n[${data.totalTurns} turns, ${data.episodes.length} episodes]\n`);
        for (const ep of data.episodes) {
          out(`\n--- Turns ${ep.from + 1}-${ep.until} ---\n`);
          out(`${ep.text.split("\n").map((l) => (l ? `  ${l}` : "")).join("\n")}\n`);
        }
      } else if (data.hits.length === 0) out(`\n${t("cli_search_empty")}\n`);
      else {
        out(`\n[${data.totalHits} matches]\n`);
        for (const hit of data.hits) out(`#${hit.turn + 1}: ${hit.snippet}\n`);
      }
    } else report(res);
    skipViews = true;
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
    skipViews = true;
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
        out(`\n--game ${forked.id}\n${t("cli_fork_note", { names: game.id })}\n`);
      } catch (error) {
        report({ ok: false, error: toFailure(error) });
      }
    }
    skipViews = true;
  } else if (line === "/retry") {
    if (failed) await call(failed.name, failed.input, failed.request);
    else report(await game.resume());
  } else if (line.startsWith("/")) {
    out(`\n! ${t("cli_unknown_cmd", { names: line.split(/\s+/, 1)[0]! })}\n`);
    skipViews = true;
  } else if (focusForm && (line === "" || parseFormArgs(focusForm, line) !== null)) {
    const parsed = parseFormArgs(focusForm, line);
    if (parsed) await call(focusForm.call, formPayload(focusForm, parsed));
    else out(`${t("invalid_input")}\n`);
  } else if (line) {
    const option = /^\d+$/.test(line) ? options[Number(line) - 1] : undefined;
    if (option) {
      out(`\n> ${option.label}\n`);
      await call(option.call, option.input);
    } else {
      await call("main@1/respond", { text: line });
    }
  }
  busy = false;
  if (!pending) {
    if (skipViews) out("\n> ");
    else await printViews(game);
  }
}
} finally {
  clearStatus();
  rl.close();
  await program.close();
}
