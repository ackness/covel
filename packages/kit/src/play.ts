/**
 * Terminal play runner (`covel play`): loads packages (asking before running
 * code/), opens or resumes a game, shows stories, numbered choices, and public
 * state changes with reasons, and supports /state, /undo, /log, /quit and --say.
 */
import path from "node:path";
import { createInterface } from "node:readline/promises";
import {
  buildLibrary,
  extendLibrary,
  loadPackage,
  openGame,
  type AppliedChange,
  type Game,
  type GameStore,
  type GameView,
  type Item,
  type Json,
  type Library,
  type LogEntry,
  type Model,
  type TurnResult,
} from "@covel/core";
import { formatProblem } from "./check.js";
import { loadPackageCode, type PackageWithDir } from "./load-code.js";
import { listConfiguredTextSlots, modelFromSlot } from "./model.js";
import { readPackageDir } from "./read-dir.js";
import { ephemeralStore, jsonlStore } from "./store.js";

export interface PlayIO {
  write(text: string): void;
  error(text: string): void;
  readLine?(prompt: string): Promise<string | null>;
  readonly interactive?: boolean;
}

export interface PlayOptions {
  readonly dir: string;
  readonly withDirs?: readonly string[];
  readonly hostSlot?: string;
  readonly keeperSlot?: string;
  readonly configPath?: string;
  readonly savePath?: string;
  readonly say?: readonly string[];
  readonly language?: string;
  readonly allowCode?: boolean;
  /** Injected models for tests (skips llm.toml loading). */
  readonly models?: { readonly host: Model; readonly keeper: Model };
  readonly io?: PlayIO;
}

export async function runPlay(
  options: PlayOptions,
): Promise<{ readonly exitCode: 0 | 1 }> {
  const { io, close } = options.io
    ? { io: options.io, close: () => {} }
    : createTerminalIO(Boolean(options.say?.length));

  try {
    const dirs = [options.dir, ...(options.withDirs ?? [])];
    const loaded: PackageWithDir[] = dirs.map((dir) => ({
      dir,
      pkg: loadPackage(readPackageDir(dir)),
    }));
    const dirByPkg = new Map(
      loaded
        .filter((e) => e.pkg.info)
        .map((e) => [e.pkg.info!.id, e.dir] as const),
    );

    const interactive = !options.say?.length && Boolean(io.interactive);
    const code = await loadPackageCode(loaded, {
      allowCode: options.allowCode,
      confirm:
        interactive && io.readLine
          ? async (prompt) => {
              const ans = await io.readLine!(prompt);
              return ans !== null && /^(?:y|yes)$/i.test(ans.trim());
            }
          : undefined,
    });

    const library = buildLibrary(
      loaded.map((e) => e.pkg),
      { code },
    );
    const errors = library.problems.filter((p) => p.level === "error");
    if (errors.length > 0 || !library.start) {
      for (const p of errors) {
        io.error(
          formatProblem(p, p.package ? dirByPkg.get(p.package) : undefined),
        );
      }
      if (!library.start)
        io.error("Cannot play: library has no valid start item.");
      return { exitCode: 1 };
    }

    const models = options.models ?? resolvePlayModels(options);
    const gameId = options.savePath ? path.basename(options.savePath) : "play";
    const store = options.savePath
      ? jsonlStore(options.savePath)
      : ephemeralStore();
    const game = await openGame({
      id: gameId,
      library,
      store,
      models,
      language: options.language,
    });

    const initial = game.view();
    if (initial.turn === 0) {
      await showTurn(await game.start(), library, store, gameId, io);
    } else {
      io.write(`Resumed at turn ${initial.turn}.`);
      const last = initial.stories.at(-1);
      if (last) showStoryAndChoices(last.text, initial.choices, io);
    }

    if (options.say && options.say.length > 0) {
      for (const line of options.say) {
        if (!(await handleLine(line, game, library, store, gameId, io, false)))
          break;
      }
      return { exitCode: 0 };
    }

    if (!io.readLine) return { exitCode: 0 };
    for (;;) {
      const line = await io.readLine("\n> ");
      if (line === null) break;
      if (!(await handleLine(line, game, library, store, gameId, io, true)))
        break;
    }
    return { exitCode: 0 };
  } catch (err) {
    io.error(err instanceof Error ? err.message : String(err));
    return { exitCode: 1 };
  } finally {
    close();
  }
}

function resolvePlayModels(options: PlayOptions): {
  readonly host: Model;
  readonly keeper: Model;
} {
  let hostSlot = options.hostSlot;
  let keeperSlot = options.keeperSlot;
  if (!hostSlot || !keeperSlot) {
    const slots = listConfiguredTextSlots(options.configPath);
    if (!hostSlot) {
      hostSlot = slots.includes("story") ? "story" : slots[0];
      if (!hostSlot)
        throw new Error("No text model slots configured in llm.toml");
    }
    if (!keeperSlot) {
      keeperSlot =
        !options.hostSlot && slots.includes("utility") ? "utility" : hostSlot;
    }
  }
  const host = modelFromSlot(hostSlot, options.configPath);
  const keeper =
    keeperSlot === hostSlot
      ? host
      : modelFromSlot(keeperSlot, options.configPath);
  return { host, keeper };
}

async function handleLine(
  raw: string,
  game: Game,
  library: Library,
  store: GameStore,
  gameId: string,
  io: PlayIO,
  recoverErrors: boolean,
): Promise<boolean> {
  const input = raw.trim();
  if (!input) return true;
  if (input === "/quit" || input === "/exit") return false;
  if (input === "/state") {
    const { entries } = await store.read(gameId);
    showState(game.view(), fullLibrary(library, entries), io);
    return true;
  }
  if (input === "/log") {
    await showLog(library, store, gameId, io);
    return true;
  }
  if (input === "/undo" || input.startsWith("/undo ")) {
    const arg = input.slice("/undo".length).trim();
    const view = game.view();
    const target = arg === "" ? view.turn - 1 : Number(arg);
    if (!Number.isInteger(target) || target < 0 || target > view.turn) {
      io.error(`Usage: /undo <n> (0 to ${view.turn})`);
      return true;
    }
    await game.undo(target);
    io.write(`Rewound to turn ${target}.`);
    const next = game.view();
    if (next.choices.length > 0) showChoices(next.choices, io);
    return true;
  }
  if (input.startsWith("/")) {
    io.write("Commands: /state, /undo <n>, /log, /quit");
    return true;
  }

  let text = input;
  const choices = game.view().choices;
  if (/^\d+$/.test(input)) {
    const idx = Number(input);
    if (idx >= 1 && idx <= choices.length) {
      text = choices[idx - 1]!;
      io.write(`> ${text}`);
    }
  }
  try {
    await showTurn(await game.play([{ text }]), library, store, gameId, io);
  } catch (err) {
    if (!recoverErrors) throw err;
    io.error(
      `Turn failed (not saved; you can repeat it): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return true;
}

async function showTurn(
  res: TurnResult,
  library: Library,
  store: GameStore,
  gameId: string,
  io: PlayIO,
): Promise<void> {
  showStoryAndChoices(res.story, res.choices, io);
  const settled = await res.settled;
  const { entries } = await store.read(gameId);
  const full = fullLibrary(library, entries);
  for (const ch of publicChangesForTurn(entries, res.turn, full)) {
    io.write(`  ${formatChange(ch, full)}`);
  }
  if (!settled.ok) io.error(`Warning: turn ${res.turn} settled with errors.`);
}

function showStoryAndChoices(
  story: string,
  choices: readonly string[],
  io: PlayIO,
): void {
  if (story) io.write(story);
  if (choices.length > 0) showChoices(choices, io);
}

function showChoices(choices: readonly string[], io: PlayIO): void {
  io.write("");
  choices.forEach((choice, i) => io.write(`${i + 1}. ${choice}`));
}

function showState(view: GameView, library: Library, io: PlayIO): void {
  const charName = new Map(view.characters.map((c) => [c.ref, c.name]));
  io.write(`Turn ${view.turn}`);
  const entries = Object.entries(view.values);
  if (entries.length === 0) {
    io.write("  (no states)");
    return;
  }
  for (const [ref, value] of entries) {
    const item = library.items.get(ref);
    const label = item?.name ?? ref;
    if (
      item?.type === "state" &&
      item.each === "character" &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const parts = Object.entries(value).map(
        ([cRef, v]) => `${charName.get(cRef) ?? cRef}=${formatValue(v)}`,
      );
      io.write(`  ${label}: ${parts.join(", ")}`);
    } else {
      io.write(`  ${label}: ${formatValue(value)}`);
    }
  }
}

async function showLog(
  library: Library,
  store: GameStore,
  gameId: string,
  io: PlayIO,
): Promise<void> {
  const { entries } = await store.read(gameId);
  if (entries.length === 0) {
    io.write("(empty log)");
    return;
  }
  const full = fullLibrary(library, entries);
  const turns = new Map<number, LogEntry[]>();
  for (const e of entries) {
    const list = turns.get(e.turn);
    if (list) list.push(e);
    else turns.set(e.turn, [e]);
  }
  for (const [turn, list] of turns) {
    const story = list.find((e) => e.event.type === "story");
    const kept = list.find((e) => e.event.type === "kept");
    const action =
      story?.event.type === "story"
        ? story.event.actions
            .map((a) => a.text)
            .filter(Boolean)
            .join(" / ")
        : "";
    io.write(action ? `Turn ${turn}: ${action}` : `Turn ${turn}: (opening)`);
    if (kept?.event.type === "kept" && kept.event.summary) {
      io.write(`  summary: ${kept.event.summary}`);
    } else if (story?.event.type === "story") {
      io.write(
        `  story: ${story.event.text.replace(/\s+/g, " ").slice(0, 120)}`,
      );
    }
    for (const ch of publicChangesForTurn(entries, turn, full)) {
      io.write(`  ${formatChange(ch, full)}`);
    }
  }
}

function fullLibrary(library: Library, entries: readonly LogEntry[]): Library {
  const created: Item[] = [];
  for (const e of entries) {
    if (e.event.type === "create") created.push(e.event.item);
  }
  return created.length > 0 ? extendLibrary(library, created) : library;
}

function publicChangesForTurn(
  entries: readonly LogEntry[],
  turn: number,
  library: Library,
): AppliedChange[] {
  return entries.flatMap((e) => {
    if (e.turn !== turn || e.event.type !== "change") return [];
    const ch = e.event.change;
    if (library.items.get(ch.state)?.secret) return [];
    if (ch.key && library.items.get(ch.key)?.secret) return [];
    return [ch];
  });
}

function formatChange(ch: AppliedChange, library: Library): string {
  const stName = library.items.get(ch.state)?.name ?? ch.state;
  const keyPart = ch.key
    ? `[${library.items.get(ch.key)?.name ?? ch.key}]`
    : "";
  const pathPart = ch.path.length > 0 ? `.${ch.path.join(".")}` : "";
  const why = ch.why ? ` — ${ch.why}` : "";
  return `${stName}${keyPart}${pathPart}: ${formatValue(ch.before)} -> ${formatValue(ch.after)}${why}`;
}

const formatValue = (v: Json): string =>
  typeof v === "string" ? v : JSON.stringify(v);

function createTerminalIO(nonInteractive: boolean): {
  readonly io: PlayIO;
  readonly close: () => void;
} {
  const interactive = !nonInteractive && Boolean(process.stdin.isTTY);
  const rl = nonInteractive
    ? undefined
    : createInterface({ input: process.stdin, output: process.stdout });
  return {
    io: {
      interactive,
      write: (text) => console.log(text),
      error: (text) => console.error(text),
      readLine: rl
        ? async (prompt) => {
            try {
              return await rl.question(prompt);
            } catch {
              return null;
            }
          }
        : undefined,
    },
    close: () => rl?.close(),
  };
}
