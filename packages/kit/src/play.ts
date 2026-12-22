/**
 * Terminal play runner (`covel play`): loads packages (asking before running
 * code/), locks `--save` while open, shows stories, numbered choices, and
 * public changes with reasons, and supports /state, /undo, /log, /quit and --say.
 */
import path from "node:path";
import { createInterface } from "node:readline/promises";
import {
  buildLibrary,
  foldLog,
  libraryInPlay,
  loadPackage,
  NONE,
  openGame,
  PLAYER,
  type AppliedChange,
  type DecisionModel,
  type Game,
  type GameState,
  type GameStore,
  type GameView,
  type Give,
  type Holder,
  type Json,
  type Library,
  type Model,
  type TurnResult,
} from "@covel/core";
import { formatProblem } from "./check.js";
import { loadPackageCode, type PackageWithDir } from "./load-code.js";
import { lockFile, type FileLock } from "./lock.js";
import {
  formatEventBasis,
  recordsByStory,
  type StoryEnding,
  type StoryGive,
  type StoryMove,
  type StoryReveal,
  type StoryTrigger,
} from "./log-records.js";
import {
  judgeFromSlot,
  listConfiguredTextSlots,
  modelFromSlot,
} from "./model.js";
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
  readonly judgeSlot?: string;
  readonly configPath?: string;
  readonly savePath?: string;
  readonly say?: readonly string[];
  readonly language?: string;
  readonly allowCode?: boolean;
  /** Injected models for tests (skips llm.toml loading). */
  readonly models?: {
    readonly host: Model;
    readonly keeper: Model;
    readonly judge?: Model | DecisionModel;
  };
  readonly io?: PlayIO;
}

export async function runPlay(
  options: PlayOptions,
): Promise<{ readonly exitCode: 0 | 1 }> {
  const { io, close } = options.io
    ? { io: options.io, close: () => {} }
    : createTerminalIO(Boolean(options.say?.length));
  let saveLock: FileLock | undefined;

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

    if (options.savePath) saveLock = lockFile(options.savePath);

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
    const ui = { shownNotices: initial.notices.length };
    if (initial.turn === 0) {
      await showTurn(await game.start(), game, library, store, gameId, ui, io);
    } else {
      io.write(`Resumed at turn ${initial.turn}.`);
      const last = initial.stories.at(-1);
      if (last) showStoryAndChoices(last.text, initial.choices, io);
    }

    if (options.say && options.say.length > 0) {
      for (const line of options.say) {
        if (
          !(await handleLine(line, game, library, store, gameId, ui, io, false))
        )
          break;
      }
      return { exitCode: 0 };
    }

    if (!io.readLine) return { exitCode: 0 };
    for (;;) {
      const line = await io.readLine("\n> ");
      if (line === null) break;
      if (!(await handleLine(line, game, library, store, gameId, ui, io, true)))
        break;
    }
    return { exitCode: 0 };
  } catch (err) {
    io.error(err instanceof Error ? err.message : String(err));
    return { exitCode: 1 };
  } finally {
    saveLock?.release();
    close();
  }
}

function resolvePlayModels(options: PlayOptions): {
  readonly host: Model;
  readonly keeper: Model;
  readonly judge: Model | DecisionModel;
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
  const judgeSlot = options.judgeSlot ?? keeperSlot;
  const judge =
    judgeSlot === keeperSlot
      ? keeper
      : judgeSlot === hostSlot
        ? host
        : judgeFromSlot(judgeSlot, options.configPath);
  return { host, keeper, judge };
}

async function handleLine(
  raw: string,
  game: Game,
  library: Library,
  store: GameStore,
  gameId: string,
  ui: { shownNotices: number },
  io: PlayIO,
  recoverErrors: boolean,
): Promise<boolean> {
  const input = raw.trim();
  if (!input) return true;
  if (input === "/quit" || input === "/exit") return false;
  if (input === "/state") {
    const { entries } = await store.read(gameId);
    const full = libraryInPlay(library, foldLog(entries));
    showState(game.view(), full, io);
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
    ui.shownNotices = next.notices.length;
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
    await showTurn(
      await game.play([{ text }]),
      game,
      library,
      store,
      gameId,
      ui,
      io,
    );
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
  game: Game,
  library: Library,
  store: GameStore,
  gameId: string,
  ui: { shownNotices: number },
  io: PlayIO,
): Promise<void> {
  showStoryAndChoices(res.story, res.choices, io);
  const settled = await res.settled;
  const { entries } = await store.read(gameId);
  const state = foldLog(entries);
  const full = libraryInPlay(library, state);
  const rec = recordsByStory(entries).get(res.turn);
  if (rec) {
    showPublicRecords(rec, full, state, io);
  }
  const notices = game.view().notices;
  for (let i = ui.shownNotices; i < notices.length; i++) {
    io.write(`  Notice: ${notices[i]!.text}`);
  }
  ui.shownNotices = notices.length;
  if (!settled.ok) io.error(`Warning: turn ${res.turn} settled with errors.`);
}

function showPublicRecords(
  rec: {
    readonly changes: readonly { readonly change: AppliedChange }[];
    readonly gives: readonly StoryGive[];
    readonly moves: readonly StoryMove[];
    readonly reveals: readonly StoryReveal[];
    readonly endings: readonly StoryEnding[];
    readonly triggers: readonly StoryTrigger[];
    readonly notices?: readonly string[];
  },
  full: Library,
  state: GameState,
  io: PlayIO,
  showTriggers = false,
): void {
  if (showTriggers) {
    for (const tr of rec.triggers) {
      const line = formatPublicTrigger(tr, full);
      if (line) io.write(`  ${line}`);
    }
    for (const text of rec.notices ?? []) {
      io.write(`  Notice: ${text}`);
    }
  }
  for (const { change } of rec.changes) {
    if (isPublicChange(change, full))
      io.write(`  ${formatChange(change, full)}`);
  }
  for (const give of rec.gives) {
    const line = formatPublicGive(give, full, state);
    if (line) io.write(`  ${line}`);
  }
  for (const move of rec.moves) {
    if (isPublicMove(move, full))
      io.write(`  ${formatMove(move, full, state)}`);
  }
  for (const rev of rec.reveals) {
    const item = full.items.get(rev.item);
    if (!item || item.secret) continue;
    io.write(`  Revealed: ${item.name}`);
    if (item.text.trim()) io.write(`    ${item.text.trim()}`);
  }
  for (const end of rec.endings) {
    io.write(`  Ending: ${end.text}`);
  }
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
  const items = [...library.items.values()];
  const hasPublicPlaces = items.some((i) => i.type === "place" && !i.secret);
  const hasPublicThings = items.some((i) => i.type === "thing" && !i.secret);

  io.write(`Turn ${view.turn}`);
  if (view.place || hasPublicPlaces) {
    io.write(`  Place: ${view.place ? view.place.name : "unknown"}`);
  }
  if (view.things.length > 0 || hasPublicThings) {
    io.write(
      `  Carrying: ${view.things.length > 0 ? view.things.map((t) => `${t.thing.name} x${t.count}`).join(", ") : "(nothing)"}`,
    );
  }
  const entries = Object.entries(view.values);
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
  if (view.revealed.length > 0) {
    io.write("  Revealed:");
    for (const item of view.revealed) {
      const body = item.text.replace(/\s+/g, " ").trim();
      io.write(body ? `    ${item.name} — ${body}` : `    ${item.name}`);
    }
  }
  if (view.ending) {
    io.write(`  Ending (turn ${view.ending.turn}): ${view.ending.text}`);
  }
  if (
    entries.length === 0 &&
    !view.place &&
    !hasPublicPlaces &&
    view.things.length === 0 &&
    !hasPublicThings &&
    view.revealed.length === 0 &&
    !view.ending
  ) {
    io.write("  (no states)");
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
  const state = foldLog(entries);
  const full = libraryInPlay(library, state);
  for (const rec of recordsByStory(entries).values()) {
    const action = rec.actions
      .map((a) => a.text)
      .filter(Boolean)
      .join(" / ");
    io.write(
      action ? `Turn ${rec.turn}: ${action}` : `Turn ${rec.turn}: (opening)`,
    );
    if (rec.summary) {
      io.write(`  summary: ${rec.summary}`);
    } else if (rec.story) {
      io.write(`  story: ${rec.story.replace(/\s+/g, " ").slice(0, 120)}`);
    }
    showPublicRecords(rec, full, state, io, true);
  }
}

function formatPublicTrigger(
  tr: StoryTrigger,
  library: Library,
): string | undefined {
  if (tr.status === "reset") return undefined;
  // Effect executions (player buttons or `each` triggers) are never rendered as public events.
  if (tr.basis?.by === "trigger" || tr.basis?.by === "player") return undefined;
  const item = library.triggers.get(tr.trigger);
  if (!item || item.secret || !item.event) return undefined;
  if (!tr.basis && tr.status !== "held") return undefined;
  const caseText =
    tr.outcome !== undefined && item.outcomes[tr.outcome]?.if
      ? ` [${item.outcomes[tr.outcome]!.if}]`
      : "";
  const who = tr.basis ? ` (${formatEventBasis(tr.basis)})` : "";
  return `event ${item.name}${caseText}: ${tr.status}${who}`;
}

/** Hide changes whose state or character is secret or no longer defined in any active package. */
function isPublicChange(ch: AppliedChange, library: Library): boolean {
  const st = library.items.get(ch.state);
  if (!st || st.secret) return false;
  if (ch.key) {
    const chItem = library.items.get(ch.key);
    if (!chItem || chItem.secret) return false;
  }
  return true;
}

function isPublicHolder(ref: string, library: Library): boolean {
  if (ref === PLAYER || ref === NONE) return true;
  const item = library.items.get(ref);
  return Boolean(item && !item.secret);
}

function isPublicGiveEntry(g: Give, library: Library): boolean {
  const thing = library.items.get(g.thing);
  if (!thing || thing.type !== "thing" || thing.secret) return false;
  return isPublicHolder(g.from, library) && isPublicHolder(g.to, library);
}

function isPublicMove(m: StoryMove, library: Library): boolean {
  if (m.who !== PLAYER) {
    const who = library.items.get(m.who);
    if (!who || who.secret) return false;
  }
  if (m.to !== NONE) {
    const to = library.items.get(m.to);
    if (!to || to.secret) return false;
  }
  return true;
}

function holderLabel(ref: Holder, library: Library, state: GameState): string {
  if (ref === PLAYER) {
    const primary = state.players[0];
    const ch = primary ? library.items.get(primary) : undefined;
    return ch && !ch.secret ? ch.name : PLAYER;
  }
  if (ref === NONE) return NONE;
  return library.items.get(ref)?.name ?? ref;
}

function formatPublicGive(
  sg: StoryGive,
  library: Library,
  state: GameState,
): string | undefined {
  const visible = sg.gives.filter((g) => isPublicGiveEntry(g, library));
  if (visible.length === 0) return undefined;
  const parts = visible.map((g) => {
    const thing = library.items.get(g.thing)?.name ?? g.thing;
    const from = holderLabel(g.from, library, state);
    const to = holderLabel(g.to, library, state);
    return `${from} -> ${to}: ${thing} x${g.count}`;
  });
  const why =
    visible.length === sg.gives.length && sg.why ? ` — ${sg.why}` : "";
  return `${parts.join(", ")}${why}`;
}

function formatMove(m: StoryMove, library: Library, state: GameState): string {
  const who = holderLabel(m.who, library, state);
  const to =
    m.to === NONE ? "unknown" : (library.items.get(m.to)?.name ?? m.to);
  return `${who} moved to ${to}`;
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
