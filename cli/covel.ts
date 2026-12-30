#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fail, toFailure, translate, type Json } from "#kernel";
import { readTexts } from "./texts.ts";
import { cmdConfig, cmdInit, cmdSkills } from "./dev-cli.ts";
import { describeModels, inspectModelsConfig } from "./models.ts";
import { runPack } from "./pack.ts";
import { problem } from "./packs.ts";
import { runPlay } from "./play.ts";
import { cmdPlugin } from "./plugin-cli.ts";
import { createProgram, forkGame, programOptions, restore, save } from "./program.ts";
import {
  assertValidViewer,
  buildScreenSnapshot,
  createGameFromOptions,
  createStreamSanitizer,
  defaultCallInput,
  focusedActionViews,
  formatBlockForTerminal,
  latestSeen,
  loadDisplayPack,
  parseKeyValueInput,
  pickableChoicesForTerminal,
  plainFailure,
  printJson,
  printTerminalViews,
  readCliVersion,
  renderShows,
  renderViews,
  requireValidTail,
  runTrackedCall,
  runTrackedResume,
  writeSanitized,
  type CallOutcome,
  type DisplayPack,
  type OperationCallbacks,
  type PlainFailure,
  type Program,
  type RenderedView,
} from "./session.ts";
import { runStdio } from "./stdio.ts";

const cliTexts = readTexts(join(import.meta.dirname, "texts"));
const tCli = (language: string, key: string, values?: Record<string, string | number>) =>
  translate(cliTexts, language, key, values) ?? key;
const viewCollapseLabel = (language: string) => (count: number) => tCli(language, "cli.collapsed_view", { count });

const HELP = `Usage: covel <command> [options]

Commands:
  play [options]                               Start interactive REPL (default) or NDJSON mode (--stdio)
  new [options]                                Create a new game and run its opening
  screen --game <id> [--tail <n>] [--section <s>]
                                               Read complete player-visible screen snapshot (read-only)
  view --game <id> [options]                   Read current views (read-only, never auto-resumes)
  inspect [method] --game <id>                 List player-callable contract methods and schemas
  call <method> [json|-|k=v...] --game <id>    Call any player-callable contract method
  say <text> --game <id>                       Shortcut for: covel call main@1/respond '{"text":...}'
  pick <n> --game <id>                         Pick the N-th (1-based) choice currently shown in views
  resume --game <id>                           Resume a pending or failed handoff
  steps --game <id>                            Inspect committed steps (read-only)
  games <list|save|restore|fork|rename|remove> Manage saved games
  plugin <list|search|add|trust|revoke|update|remove|sources>
                                               Install, trust, and manage plugins (shared with Desktop/Web via --home)
  init <world|plugin> [dir]                    Scaffold a starter world or QuickJS plugin pack (with Agent Skills)
  skills <list|sync|path> [dir]                Sync/update standard .agents/skills/ for AI coding agents
  config                                       Inspect effective paths, home dir, models, sources, packs & skills
  models [list|check]                          Inspect or validate model configuration
  pack <subcommand>                            Manage, validate, or author worlds and plugins

Global options:
  --home <dir>                                 Data directory (sets games.db, packs/, models.json; default: $COVEL_HOME or ~/.covel)
  --games <file|url>                           SQLite path or PostgreSQL URL (default: $COVEL_GAMES or $COVEL_HOME/games.db)
  --packs <folder>                             Extra packs directory (default: $COVEL_PACKS or $COVEL_HOME/packs)
  --models <file>                              Model config file (default: $COVEL_MODELS or $COVEL_HOME/models.json)
  --debug <file>                               Append private JSONL call trace (default: $COVEL_DEBUG)
  --game <id>                                  Target save ID (default: $COVEL_GAME)
  --language <tag>                             Reader / new-game language (default: $COVEL_LANGUAGE or locale)
  --display <id|path>                          Declarative CLI display pack (default: $COVEL_DISPLAY; ignored under --safe)
  --safe                                       Safe Mode: disable display packs & third-party host providers ($COVEL_SAFE=1)
  --demo                                       Use offline deterministic demo model
  --with-views                                 Include rendered views on new/call/say/pick/resume output
  --json                                       Emit machine-readable JSON output
  --version, -v                                Print Covel CLI version
  --help, -h                                   Show help (pass after a subcommand for details)

Environment defaults (CLI flags always take precedence):
  COVEL_HOME, COVEL_GAMES, COVEL_MODELS, COVEL_PACKS, COVEL_DEBUG, COVEL_GAME, COVEL_LANGUAGE, COVEL_DISPLAY, COVEL_SAFE`;

const envGame = process.env.COVEL_GAME?.trim() || undefined;
const envLanguage = process.env.COVEL_LANGUAGE?.trim() || Intl.DateTimeFormat().resolvedOptions().locale;
const envDisplay = process.env.COVEL_DISPLAY?.trim() || undefined;
const envSafe = process.env.COVEL_SAFE === "1" || process.env.COVEL_SAFE === "true";

function resolveDisplay(program: Program, opts: { display?: string; safe?: boolean; packs?: string }): DisplayPack | undefined {
  if (opts.safe || !opts.display) return undefined;
  const loaded = loadDisplayPack(opts.display, program.packs, opts.packs);
  if (loaded.error) {
    console.error(`! display fallback (${opts.display}): ${loaded.error}`);
    return undefined;
  }
  return loaded.pack;
}

function printOutcomeErrors(outcome: CallOutcome): void {
  if (!outcome.ok && outcome.error) console.error(`! ${outcome.error.code}: ${outcome.error.message}`);
  if (
    outcome.handoffError &&
    (!outcome.error || outcome.handoffError.code !== outcome.error.code || outcome.handoffError.message !== outcome.error.message)
  ) {
    console.error(`! handoff ${outcome.handoffError.code}: ${outcome.handoffError.message}`);
  }
}

async function readJsonArg(raw: string | undefined): Promise<Json | undefined> {
  if (raw === undefined) return undefined;
  const text = raw === "-" ? await new Promise<string>((res, rej) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => { buf += d; });
    process.stdin.on("end", () => res(buf));
    process.stdin.on("error", rej);
  }) : raw;
  try {
    return JSON.parse(text) as Json;
  } catch (error) {
    throw fail("invalid_input", `Invalid JSON input: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseOptionalInt(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw fail("invalid_input", `${label} must be a non-negative integer`);
  return Number(raw);
}

const commonOptions = {
  ...programOptions,
  help: { type: "boolean", short: "h" },
  demo: { type: "boolean" },
  json: { type: "boolean" },
  "with-views": { type: "boolean", default: false },
  safe: { type: "boolean", default: envSafe },
  display: { type: "string", ...(envDisplay ? { default: envDisplay } : {}) },
  game: { type: "string", ...(envGame ? { default: envGame } : {}) },
  language: { type: "string", default: envLanguage },
} as const;

async function cmdNew(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      ...commonOptions,
      world: { type: "string", default: "mistport" },
      new: { type: "boolean", default: false },
      with: { type: "string", multiple: true },
      gameplay: { type: "string" },
      plugins: { type: "string", multiple: true },
      without: { type: "string", multiple: true },
      "persona-name": { type: "string" },
      persona: { type: "string" },
    },
  });
  if (values.help) {
    console.log(`Usage: covel new [options]
  --world <id|folder>    Starting world (default: mistport)
  --game <id>            Save ID (or omit / pass --new to generate a fresh ID)
  --new                  Force generating a fresh save ID even if COVEL_GAME is set
  --with <id|folder>     Layer an extension pack (repeatable)
  --gameplay <pack>      Override gameplay preset (story, tabletop-rpg, chronicle, etc.)
  --plugins <ids>        Override enabled plugins (comma-separated or repeatable)
  --without <ids>        Remove plugins from starting set
  --persona-name <name>  Player character name (when official.character is absent)
  --persona <text>       Player persona description
  --language <tag>       Game and reader language (default: $COVEL_LANGUAGE or locale)
  --games / --models / --packs / --debug / --with-views / --demo / --json`);
    return;
  }
  const program = await createProgram({ ...values, models: values.demo ? undefined : values.models });
  try {
    const { game, title } = await createGameFromOptions(program, {
      world: values.world,
      game: values.game ?? "default",
      new: values.new || !values.game,
      language: values.language,
      with: values.with,
      gameplay: values.gameplay,
      plugins: values.plugins,
      without: values.without,
      personaName: values["persona-name"],
      persona: values.persona,
    });
    const outcome = await runTrackedResume(game, { language: values.language });
    const views = await renderViews(game, values.language);
    if (values.json) {
      printJson({
        ok: outcome.ok,
        game: game.id,
        title,
        seen: outcome.seen,
        steps: outcome.steps,
        views,
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(outcome.handoffError ? { handoffError: outcome.handoffError } : {}),
      });
    } else {
      const display = resolveDisplay(program, values);
      writeSanitized(`${title} (--game ${game.id})\n`);
      for (const s of outcome.steps) for (const shown of s.shows) writeSanitized(`\n${formatBlockForTerminal(shown.block).lines.join("\n")}\n`);
      printTerminalViews(views, { collapseLong: true, collapseLabel: viewCollapseLabel(values.language), display });
      printOutcomeErrors(outcome);
    }
    if (!outcome.ok || outcome.handoffError) process.exitCode = 1;
  } finally {
    await program.close();
  }
}

async function cmdScreen(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      ...commonOptions,
      viewer: { type: "string", default: "local" },
      tail: { type: "string" },
      section: { type: "string" },
    },
  });
  if (values.help) {
    console.log(`Usage: covel screen --game <id> [options]
  Read-only player-visible screen snapshot (world, steps, views, methods, seen, canUndo/canChange).
  --game <id>       Save ID (default: $COVEL_GAME)
  --tail <n>        Number of recent story-line steps to include (0..100, default: 20)
  --section <s>     Filter terminal output: story, views, status, panel, focus, ideas, scene
  --viewer <id>     Viewer identity (default: local)
  --display / --safe / --language / --games / --packs / --json`);
    return;
  }
  if (!values.game) throw fail("invalid_input", "Missing --game <id> (or set COVEL_GAME)");
  const section = values.section?.trim();
  const validSections = new Set(["story", "views", "status", "panel", "focus", "ideas", "scene"]);
  if (section && !validSections.has(section)) {
    throw fail("invalid_input", `Invalid --section "${section}" (expected: ${[...validSections].join(", ")})`);
  }
  const tail = requireValidTail(parseOptionalInt(values.tail, "--tail"));
  const hasModel = !values.demo && Boolean(inspectModelsConfig(values.models).config);
  const program = await createProgram({ ...values, models: undefined });
  try {
    const game = await program.kernel.open(values.game);
    const totalSteps = game.steps().length;
    const snapshot = await buildScreenSnapshot(game, program, { language: values.language, viewer: values.viewer, tail, hasModel });
    if (values.json) printJson({ ok: true, ...snapshot });
    else {
      const display = resolveDisplay(program, values);
      const header = snapshot.world ? `${snapshot.world.title} (${snapshot.game}, step #${snapshot.seen})` : `${snapshot.game} (step #${snapshot.seen})`;
      writeSanitized(`${header}\n`);
      const showStory = !section || section === "story";
      const showViews = !section || section !== "story";
      if (showStory) {
        if (totalSteps > snapshot.steps.length && snapshot.steps.length > 0) {
          writeSanitized(`${tCli(values.language, "cli.omitted_steps", { count: totalSteps - snapshot.steps.length })}\n`);
        }
        for (const s of snapshot.steps) {
          if (s.said) writeSanitized(`\n> ${s.said}\n`);
          for (const shown of s.shows) writeSanitized(`\n${formatBlockForTerminal(shown.block).lines.join("\n")}\n`);
        }
      }
      if (showViews) {
        const viewFilter = section && section !== "views" ? (v: RenderedView) => v.place === section : undefined;
        const anyMatching = viewFilter ? snapshot.views.some(viewFilter) : snapshot.views.length > 0;
        if (showStory && snapshot.steps.length > 0 && anyMatching) writeSanitized("\n");
        printTerminalViews(snapshot.views, {
          showHeaders: true,
          collapseLong: true,
          collapseLabel: viewCollapseLabel(values.language),
          display,
          filter: viewFilter,
        });
      }
    }
  } finally {
    await program.close();
  }
}

async function cmdView(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { ...commonOptions, viewer: { type: "string", default: "local" } } });
  if (values.help) return console.log("Usage: covel view --game <id> [--viewer <id>] [--display <id|path>] [--safe] [--language <tag>] [--json]");
  if (!values.game) throw fail("invalid_input", "Missing --game <id> (or set COVEL_GAME)");
  const program = await createProgram({ ...values, models: undefined });
  try {
    const game = await program.kernel.open(values.game);
    const views = await renderViews(game, values.language, values.viewer);
    const seen = latestSeen(game);
    if (values.json) printJson({ ok: true, game: game.id, seen, views });
    else printTerminalViews(views, { showHeaders: true, display: resolveDisplay(program, values) });
  } finally {
    await program.close();
  }
}

async function cmdInspect(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: commonOptions, allowPositionals: true });
  if (values.help) return console.log("Usage: covel inspect [contract@1/method] --game <id> [--json]");
  if (!values.game) throw fail("invalid_input", "Missing --game <id>");
  const program = await createProgram({ ...values, models: undefined });
  try {
    const game = await program.kernel.open(values.game);
    const filter = positionals[0];
    const methods = filter ? game.methods().filter((m) => m.name === filter) : game.methods();
    if (filter && methods.length === 0) throw fail("not_found", `No player method ${filter}`);
    const seen = latestSeen(game);
    if (values.json) printJson({ ok: true, game: game.id, seen, methods });
    else {
      for (const m of methods) {
        const conflict = m.conflict ? ` [CONFLICT: ${m.conflict.join(", ")}]` : "";
        writeSanitized(`${m.name.padEnd(28)} ${m.effect.padEnd(5)} ${m.plugin}${conflict}${m.description ? ` - ${m.description}` : ""}\n`);
        if (filter) writeSanitized(`  input:  ${JSON.stringify(m.input)}\n  output: ${JSON.stringify(m.output)}\n`);
      }
    }
  } finally {
    await program.close();
  }
}

async function runAndPrintTracked(
  program: Program,
  game: Awaited<ReturnType<Program["kernel"]["open"]>>,
  opts: {
    json?: boolean;
    withViews: boolean;
    showViewsByDefault?: boolean;
    printValue?: boolean;
    silentOkLabel?: string;
    headerLine?: string;
    jsonExtra?: Record<string, unknown>;
    language: string;
    viewer: string;
    display?: string;
    safe?: boolean;
    packs?: string;
  },
  exec: (cb: OperationCallbacks) => Promise<CallOutcome>,
): Promise<void> {
  const isJson = Boolean(opts.json);
  if (opts.withViews || !isJson) assertValidViewer(opts.viewer);
  if (!isJson && opts.headerLine) writeSanitized(`${opts.headerLine}\n`);
  let previewed = "";
  const stream = createStreamSanitizer();
  const flushPreview = () => {
    const tail = stream.flush();
    if (tail) process.stdout.write(tail);
    if (previewed) writeSanitized("\n");
  };
  const outcome = await exec(isJson ? {} : {
    onPreview(text) {
      if (!previewed) writeSanitized("\n");
      previewed += text;
      const clean = stream.push(text);
      if (clean) process.stdout.write(clean);
    },
    onDiscard() {
      flushPreview();
      previewed = "";
    },
    onStep(step) {
      flushPreview();
      for (const shown of step.shows) {
        if (shown.block.type === "text" && previewed.startsWith(shown.block.text)) {
          previewed = previewed.slice(shown.block.text.length);
          continue;
        }
        writeSanitized(`\n${formatBlockForTerminal(shown.block).lines.join("\n")}\n`);
      }
      previewed = "";
    },
  });
  if (!isJson) flushPreview();
  const wantViews = opts.withViews || (!isJson && outcome.ok && (Boolean(opts.showViewsByDefault) || outcome.steps.length > 0));
  let views: RenderedView[] | undefined;
  let viewsError: PlainFailure | undefined;
  if (wantViews) {
    try {
      views = await renderViews(game, opts.language, opts.viewer);
    } catch (error) {
      viewsError = plainFailure(toFailure(error));
    }
  }
  if (isJson) {
    printJson({
      game: game.id,
      ...(opts.jsonExtra ?? {}),
      ...outcome,
      ...(views && opts.withViews ? { views } : {}),
      ...(viewsError && opts.withViews ? { viewsError } : {}),
    });
  } else {
    const display = resolveDisplay(program, opts);
    if (opts.printValue && outcome.ok && outcome.value !== null && outcome.value !== undefined) printJson(outcome.value);
    else if (opts.silentOkLabel && outcome.ok && outcome.steps.length > 0 && outcome.steps.every((s) => s.shows.length === 0)) {
      writeSanitized(`OK (${opts.silentOkLabel}, step #${outcome.seen})\n`);
    }
    if (views && outcome.ok) {
      const list = opts.withViews ? views : focusedActionViews(views);
      printTerminalViews(list, { showHeaders: opts.withViews, collapseLong: opts.withViews, collapseLabel: viewCollapseLabel(opts.language), display });
    }
    if (viewsError) console.error(`! views ${viewsError.code}: ${viewsError.message}`);
    printOutcomeErrors(outcome);
  }
  if (!outcome.ok || outcome.handoffError) process.exitCode = 1;
}

const callOptions = {
  ...commonOptions,
  request: { type: "string" as const },
  seen: { type: "string" as const },
  actor: { type: "string" as const, default: "local" },
  viewer: { type: "string" as const, default: "local" },
};

async function cmdCall(argv: string[], preset?: { name: string; input: Json; showViewsByDefault?: boolean }): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: callOptions,
    allowPositionals: true,
  });
  if (values.help) {
    console.log(`Usage: covel call <contract@1/method> [json|-|key=value...] --game <id> [options]
  [json|-|k=v...]   JSON input, "-" for stdin, key=value pairs (typed via schema), or omit for schema default
  --game <id>       Save ID (default: $COVEL_GAME)
  --request <id>    Idempotent request ID for deduplicated retries
  --seen <n>        Expected global head step seq (rejects stale calls with expired)
  --actor <id>      Actor identity (default: local)
  --viewer <id>     Viewer identity when --with-views is set (default: local)
  --with-views      Include updated views in JSON or terminal output
  --display / --safe / --games / --models / --packs / --debug / --language / --demo / --json`);
    return;
  }
  if (!values.game) throw fail("invalid_input", "Missing --game <id> (or set COVEL_GAME)");
  const name = preset?.name ?? positionals[0];
  if (!name || !name.includes("/")) throw fail("invalid_input", "Expected <contract@1/method>");
  const extraArgs = preset ? [] : positionals.slice(1);
  const seen = parseOptionalInt(values.seen, "--seen");
  const program = await createProgram({ ...values, models: values.demo ? undefined : values.models });
  try {
    const game = await program.kernel.open(values.game);
    let input: Json;
    if (preset) input = preset.input;
    else if (extraArgs.length === 0) input = defaultCallInput(game, name);
    else {
      const kv = parseKeyValueInput(game, name, extraArgs);
      if (kv) input = kv;
      else if (extraArgs.length === 1) input = (await readJsonArg(extraArgs[0])) ?? null;
      else throw fail("invalid_input", "Pass either one JSON argument or key=value pairs");
    }
    await runAndPrintTracked(
      program,
      game,
      {
        json: values.json,
        withViews: values["with-views"],
        showViewsByDefault: preset?.showViewsByDefault,
        printValue: true,
        silentOkLabel: name,
        language: values.language,
        viewer: values.viewer,
        display: values.display,
        safe: values.safe,
        packs: values.packs,
      },
      (cb) => runTrackedCall(game, { name, input, language: values.language, request: values.request, seen, actor: values.actor, ...cb }),
    );
  } finally {
    await program.close();
  }
}

async function cmdSay(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: callOptions, allowPositionals: true });
  if (values.help) {
    console.log(`Usage: covel say <text> --game <id> [options]
  Shortcut for: covel call main@1/respond '{"text":...}'
  --game <id>       Save ID (default: $COVEL_GAME)
  --request <id>    Idempotent request ID
  --seen <n>        Expected global head step seq
  --actor <id>      Actor identity (default: local)
  --with-views      Include updated views in JSON output (terminal mode prints choices automatically)
  --home / --games / --models / --packs / --debug / --language / --demo / --json`);
    return;
  }
  const text = positionals.join(" ").trim();
  if (!text) throw fail("invalid_input", "Usage: covel say <text> --game <id> [options]");
  await cmdCall(argv, { name: "main@1/respond", input: { text }, showViewsByDefault: true });
}

async function cmdPick(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...commonOptions,
      viewer: { type: "string", default: "local" },
      request: { type: "string" },
      seen: { type: "string" },
      actor: { type: "string", default: "local" },
    },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(`Usage: covel pick <n> --game <id> [options]
  <n>               1-based choice number from current views
  --game <id>       Save ID (default: $COVEL_GAME)
  --viewer <id>     Viewer identity (default: local)
  --request <id>    Idempotent request ID
  --seen <n>        Expected global head step seq
  --actor <id>      Actor identity (default: local)
  --with-views      Include updated views in JSON output (terminal mode prints next choices automatically)
  --games / --models / --packs / --debug / --language / --demo / --json`);
    return;
  }
  if (!values.game) throw fail("invalid_input", "Missing --game <id> (or set COVEL_GAME)");
  const n = parseOptionalInt(positionals[0], "<n>");
  if (!n || n < 1) throw fail("invalid_input", "Expected 1-based choice number");
  const seen = parseOptionalInt(values.seen, "--seen");
  const program = await createProgram({ ...values, models: values.demo ? undefined : values.models });
  try {
    const game = await program.kernel.open(values.game);
    const choices = pickableChoicesForTerminal(await renderViews(game, values.language, values.viewer));
    const picked = choices[n - 1];
    if (!picked) throw fail("not_found", `Choice ${n} not available (${choices.length} choices)`);
    await runAndPrintTracked(
      program,
      game,
      {
        json: values.json,
        withViews: values["with-views"],
        showViewsByDefault: true,
        headerLine: `> ${picked.label}`,
        jsonExtra: { picked: { index: n, label: picked.label, call: picked.call } },
        language: values.language,
        viewer: values.viewer,
        display: values.display,
        safe: values.safe,
        packs: values.packs,
      },
      (cb) => runTrackedCall(game, { name: picked.call, input: picked.input, language: values.language, request: values.request, seen, actor: values.actor, ...cb }),
    );
  } finally {
    await program.close();
  }
}

async function cmdResume(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { ...commonOptions, viewer: { type: "string", default: "local" } },
  });
  if (values.help) {
    console.log(`Usage: covel resume --game <id> [options]
  --game <id>       Save ID (default: $COVEL_GAME)
  --viewer <id>     Viewer identity when --with-views is set (default: local)
  --with-views      Include updated views in JSON or terminal output
  --games / --models / --packs / --debug / --language / --demo / --json`);
    return;
  }
  if (!values.game) throw fail("invalid_input", "Missing --game <id> (or set COVEL_GAME)");
  const program = await createProgram({ ...values, models: values.demo ? undefined : values.models });
  try {
    const game = await program.kernel.open(values.game);
    await runAndPrintTracked(
      program,
      game,
      {
        json: values.json,
        withViews: values["with-views"],
        language: values.language,
        viewer: values.viewer,
        display: values.display,
        safe: values.safe,
        packs: values.packs,
      },
      (cb) => runTrackedResume(game, { language: values.language, ...cb }),
    );
  } finally {
    await program.close();
  }
}

async function cmdSteps(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { ...commonOptions, tail: { type: "string" }, all: { type: "boolean", default: false } },
  });
  if (values.help) return console.log("Usage: covel steps --game <id> [--tail <n>] [--all] [--json]");
  if (!values.game) throw fail("invalid_input", "Missing --game <id>");
  const tail = requireValidTail(parseOptionalInt(values.tail, "--tail"));
  const program = await createProgram({ ...values, models: undefined });
  try {
    const game = await program.kernel.open(values.game);
    const source = values.all ? game.allSteps() : game.steps();
    const slice = tail === undefined ? source : tail === 0 ? [] : source.slice(-tail);
    const steps = slice.map((s) => ({
      seq: s.seq,
      parent: s.parent,
      time: s.time,
      call: s.call,
      shows: renderShows(game, s.shows, values.language),
    }));
    if (values.json) printJson({ ok: true, game: game.id, seen: latestSeen(game), steps });
    else {
      for (const s of steps) writeSanitized(`#${s.seq} (parent ${s.parent ?? "-"}) ${s.call.name} [${s.call.from.type}:${s.call.from.id}]\n`);
    }
  } finally {
    await program.close();
  }
}

async function cmdGames(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { ...commonOptions, step: { type: "string" } },
    allowPositionals: true,
  });
  const [action, a, b] = positionals;
  if (values.help || !action) {
    console.log(`Usage: covel games <action> [args] [options]
  list                           List saved games
  save [id] <file>               Export save to a new file (refuses to overwrite existing files)
  restore <file>                 Import a save file as a new game
  fork [id] [--step <n>]         Fork a save (or from a specific step) into a new independent save
  rename [id] <title>            Set a display title on a save
  remove [id]                    Permanently delete a save (no confirmation prompt)

Note: when [id] is omitted for save/fork/rename/remove, --game or $COVEL_GAME is used.`);
    return;
  }
  const program = await createProgram({ ...values, models: undefined });
  try {
    if (action === "list") {
      const rows = await program.kernel.list();
      const games = rows.map((g) => {
        const world = g.origin && typeof g.origin === "object" && !Array.isArray(g.origin) && typeof g.origin.world === "string" ? g.origin.world : null;
        return { ...g, world };
      });
      if (values.json) printJson({ ok: true, games });
      else for (const g of games) writeSanitized(`${[g.game, g.time, g.world ?? "", g.title ?? ""].filter(Boolean).join("\t")}\n`);
      return;
    }
    if (action === "save") {
      const id = b ? a : values.game;
      const file = b ?? a;
      if (!id || !file) throw fail("invalid_input", "Usage: covel games save [id] <file> (uses --game / COVEL_GAME when id is omitted)");
      const data = await save(program.kernel, id);
      try {
        await writeFile(file, JSON.stringify(data), { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw fail("conflict", `File already exists: ${file}`);
        throw error;
      }
      if (values.json) printJson({ ok: true, game: id, file });
      else writeSanitized(`Saved ${id} -> ${file}\n`);
      return;
    }
    if (action === "restore") {
      if (!a) throw fail("invalid_input", "Usage: covel games restore <file>");
      const game = await restore(program.kernel, program.packs, JSON.parse(await readFile(a, "utf8")));
      if (values.json) printJson({ ok: true, game: game.id, seen: latestSeen(game) });
      else writeSanitized(`Restored --game ${game.id}\n`);
      return;
    }
    if (action === "fork") {
      const id = a ?? values.game;
      if (!id) throw fail("invalid_input", "Usage: covel games fork [id] [--step <n>] (uses --game / COVEL_GAME when id is omitted)");
      const step = parseOptionalInt(values.step, "--step");
      const forked = await forkGame(program.kernel, program.packs, id, { ...(step !== undefined ? { step } : {}), assets: program.assets });
      if (values.json) printJson({ ok: true, from: id, game: forked.id });
      else writeSanitized(`Forked ${id} -> --game ${forked.id}\n`);
      return;
    }
    if (action === "rename") {
      const id = b !== undefined ? a : values.game;
      const title = b !== undefined ? b : a;
      if (!id || title === undefined) throw fail("invalid_input", "Usage: covel games rename [id] <title> (uses --game / COVEL_GAME when id is omitted)");
      await program.kernel.rename(id, title);
      if (values.json) printJson({ ok: true, game: id, title });
      else writeSanitized(`Renamed ${id}\n`);
      return;
    }
    if (action === "remove") {
      const id = a ?? values.game;
      if (!id) throw fail("invalid_input", "Usage: covel games remove [id] (uses --game / COVEL_GAME when id is omitted)");
      const existing = await program.kernel.list();
      if (!existing.some((g) => g.game === id)) throw fail("not_found", `No game ${id}`);
      await program.kernel.remove(id);
      if (values.json) printJson({ ok: true, removed: id });
      else writeSanitized(`Removed ${id}\n`);
      return;
    }
    throw fail("invalid_input", `Unknown games action: ${action}`);
  } finally {
    await program.close();
  }
}

async function cmdModels(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: commonOptions, allowPositionals: true });
  const action = positionals[0] ?? "list";
  if (values.help) return console.log("Usage: covel models [list|check] [--models <file>] [--json]");
  if (action !== "list" && action !== "check") throw fail("invalid_input", `Unknown models action: ${action}`);
  const inspected = inspectModelsConfig(values.models);
  const view = describeModels(values.models);
  if (values.json) {
    printJson({ ok: !inspected.error, path: values.models, configured: inspected.config !== undefined, ...(inspected.error ? { error: inspected.error } : {}), ...view });
  } else {
    if (inspected.error) console.error(`! ${values.models}: ${inspected.error}`);
    writeSanitized(`Models file: ${values.models} (${inspected.config ? "configured" : "demo/unconfigured"})\n`);
    for (const p of view.providers) writeSanitized(`  provider ${p.name} (${p.type}) url=${p.url || "-"} key=${p.keySource}\n`);
    for (const [task, ref] of Object.entries(view.text)) writeSanitized(`  task ${task} -> ${ref}\n`);
  }
  if (inspected.error) process.exitCode = 1;
}

async function cmdPlay(argv: string[]): Promise<void> {
  if (!argv.includes("--stdio")) return runPlay(argv);
  const { values } = parseArgs({
    args: argv,
    options: {
      ...commonOptions,
      stdio: { type: "boolean", default: false },
      world: { type: "string", default: "mistport" },
      new: { type: "boolean", default: false },
      with: { type: "string", multiple: true },
      gameplay: { type: "string" },
      plugins: { type: "string", multiple: true },
      without: { type: "string", multiple: true },
      "persona-name": { type: "string" },
      persona: { type: "string" },
    },
  });
  if (values.help) {
    console.log(`Usage: covel play --stdio --game <id> [--new --world <id|folder>] [options]

NDJSON v1 stdin/stdout protocol (one JSON object per line on stdin; stdout emits JSON events only):
  {"id":"s1","op":"screen","v":1,"tail":20}
  {"id":"1","op":"view","viewer":"local"}
  {"id":"2","op":"inspect","name":"check@1/roll"}
  {"id":"3","op":"call","name":"main@1/respond","input":{"text":"..."},"request":"r1","seen":1,"withViews":true}
  {"id":"4","op":"resume","withViews":true}
  {"id":"5","op":"steps","tail":5,"all":false}
  {"id":"6","op":"stop","request":"r1"}   (bypasses queue to cancel an active/queued call; close stdin / EOF to exit)`);
    return;
  }
  if (!values.game && !values.new) throw fail("invalid_input", "Specify --game <id> (existing) or --new [--world <id>] for --stdio");
  const program = await createProgram({ ...values, models: values.demo ? undefined : values.models });
  try {
    const game = values.new
      ? (await createGameFromOptions(program, {
          world: values.world,
          game: values.game ?? "default",
          new: !values.game,
          language: values.language,
          with: values.with,
          gameplay: values.gameplay,
          plugins: values.plugins,
          without: values.without,
          personaName: values["persona-name"],
          persona: values.persona,
        })).game
      : await program.kernel.open(values.game!);
    await runStdio(game, program, values.language);
  } finally {
    await program.close();
  }
}

const COMMANDS = new Set(["play", "new", "screen", "view", "inspect", "call", "say", "pick", "resume", "steps", "games", "plugin", "init", "skills", "config", "models", "pack"]);
const VALUE_FLAGS = new Set([
  "--home", "--games", "--packs", "--models", "--debug", "--game", "--language", "--display",
  "--world", "--with", "--gameplay", "--plugins", "--without", "--persona-name", "--persona",
  "--viewer", "--actor", "--request", "--seen", "--tail", "--section", "--step", "--save", "--restore",
  "--id", "--subpath", "--catalog", "--entry", "--zip", "--book", "--chapters",
]);

function applyHomeFlag(argv: string[]): { argv: string[]; homeDir?: string } {
  let homeRaw: string | undefined;
  let hasGames = false;
  let hasPacks = false;
  let hasModels = false;
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--") {
      out.push(...argv.slice(i));
      break;
    }
    if (tok === "--home") {
      if (i + 1 >= argv.length) throw fail("invalid_input", "Missing value for --home");
      homeRaw = argv[++i]!;
      continue;
    }
    if (tok.startsWith("--home=")) {
      homeRaw = tok.slice(7);
      continue;
    }
    if (tok === "--games" || tok.startsWith("--games=")) hasGames = true;
    if (tok === "--packs" || tok.startsWith("--packs=")) hasPacks = true;
    if (tok === "--models" || tok.startsWith("--models=")) hasModels = true;
    out.push(tok);
  }
  if (!homeRaw?.trim()) return { argv: out };
  const homeDir = resolve(homeRaw.trim());
  const injected: string[] = [];
  if (!hasGames) injected.push("--games", join(homeDir, "games.db"));
  if (!hasPacks) injected.push("--packs", join(homeDir, "packs"));
  if (!hasModels) injected.push("--models", join(homeDir, "models.json"));
  return { argv: [...injected, ...out], homeDir };
}

function extractSubcommand(argv: string[]): { cmd?: string; rest: string[] } {
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--") return { rest: argv };
    if (tok.startsWith("-")) {
      if (!tok.includes("=") && VALUE_FLAGS.has(tok)) i++;
      continue;
    }
    return { cmd: tok, rest: [...argv.slice(0, i), ...argv.slice(i + 1)] };
  }
  return { rest: argv };
}

export async function runCovel(rawArgv: string[]): Promise<void> {
  process.env.COVEL_CLI_INVOKED = "covel";
  if (rawArgv.length === 1 && (rawArgv[0] === "--version" || rawArgv[0] === "-v")) return console.log(readCliVersion());
  if (rawArgv.length === 1 && (rawArgv[0] === "--help" || rawArgv[0] === "-h")) return console.log(HELP);
  const { argv, homeDir } = applyHomeFlag(rawArgv);
  const { cmd, rest } = extractSubcommand(argv);
  if (!cmd) return cmdPlay(argv);
  if (!COMMANDS.has(cmd)) throw fail("invalid_input", `Unknown command "${cmd}". Run "covel --help".`);
  switch (cmd) {
    case "play": return cmdPlay(rest);
    case "new": return cmdNew(rest);
    case "screen": return cmdScreen(rest);
    case "view": return cmdView(rest);
    case "inspect": return cmdInspect(rest);
    case "call": return cmdCall(rest);
    case "say": return cmdSay(rest);
    case "pick": return cmdPick(rest);
    case "resume": return cmdResume(rest);
    case "steps": return cmdSteps(rest);
    case "games": return cmdGames(rest);
    case "plugin": return cmdPlugin(rest, homeDir);
    case "init": return cmdInit(rest);
    case "skills": return cmdSkills(rest, homeDir);
    case "config": return cmdConfig(rest, homeDir);
    case "models": return cmdModels(rest);
    case "pack": return runPack(rest);
    default: throw fail("invalid_input", `Unknown command "${cmd}". Run "covel --help".`);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(0);
    throw err;
  });
  runCovel(process.argv.slice(2)).catch((error) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const normalized = typeof code === "string" && code.startsWith("ERR_PARSE_ARGS_")
      ? fail("invalid_input", error instanceof Error ? error.message : String(error))
      : toFailure(error);
    const failure = plainFailure(normalized);
    if (process.argv.includes("--json")) printJson({ ok: false, error: failure });
    else console.error(problem(normalized));
    process.exitCode = 1;
  });
}
