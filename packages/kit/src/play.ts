/**
 * Terminal play runner (`covel play`): loads packages (asking before running
 * code/), locks `--save` while open, shows stories, numbered choices, and
 * public changes with reasons, and supports /state, /panels, /press, /undo, /log, /quit and --say.
 */
import path from "node:path";
import { createInterface } from "node:readline/promises";
import {
  foldLog,
  libraryInPlay,
  loadPackage,
  NONE,
  openGame,
  parseRef,
  pickPlainLanguage,
  PLAYER,
  type AgreeResult,
  type AppliedChange,
  type DecisionModel,
  type Game,
  type GameState,
  type GameStore,
  type GameView,
  type Give,
  type GiveShortfall,
  type Holder,
  type Json,
  type Library,
  type LogEntry,
  type Model,
  type Panel,
  type PanelButton,
  type PanelRow,
  type PendingConsent,
  type PendingPackage,
  type PlainLanguage,
  type PressRefusal,
  type ReplaceConflict,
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
  /** Non-interactive extension consent package IDs (`--agree <id>`). */
  readonly agree?: readonly string[];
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

interface ShownPanelRow {
  readonly view: string;
  readonly item: string;
  readonly name: string;
}

interface PlayUI {
  shownNotices: number;
  seenSeq: number;
  lastPanels?: readonly ShownPanelRow[];
}

function loadExtraPackage(
  dir: string,
  worldId: string | undefined,
): { readonly entry?: PackageWithDir; readonly error?: string } {
  let pkg;
  try {
    pkg = loadPackage(readPackageDir(dir));
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  if (!pkg.info) {
    const errs = pkg.problems
      .filter((p) => p.level === "error")
      .map((p) => formatProblem(p, dir));
    return {
      error:
        errs.length > 0
          ? errs.join("; ")
          : "package manifest could not be read",
    };
  }
  if (pkg.info.kind === "world") {
    return { error: `cannot attach a second world package ("${pkg.info.id}")` };
  }
  if (worldId !== undefined && pkg.info.id === worldId) {
    return {
      error: `package id "${pkg.info.id}" collides with the world package`,
    };
  }
  return { entry: { dir, pkg } };
}

export async function runPlay(
  options: PlayOptions,
): Promise<{ readonly exitCode: 0 | 1 }> {
  const { io, close } = options.io
    ? { io: options.io, close: () => {} }
    : createTerminalIO(Boolean(options.say?.length));
  let saveLock: FileLock | undefined;

  try {
    const worldEntry: PackageWithDir = {
      dir: options.dir,
      pkg: loadPackage(readPackageDir(options.dir)),
    };
    const worldId = worldEntry.pkg.info?.id;
    const worldProblemSet = new Set(worldEntry.pkg.problems);
    let loaded: PackageWithDir[] = [worldEntry];
    for (const withDir of options.withDirs ?? []) {
      const extra = loadExtraPackage(withDir, worldId);
      if (extra.entry) {
        loaded.push(extra.entry);
      } else {
        io.error(`Warning: skipping "${withDir}": ${extra.error}`);
      }
    }

    const interactive = !options.say?.length && Boolean(io.interactive);
    const skippedCode = new Set<PackageWithDir>();
    const code = await loadPackageCode(loaded, {
      allowCode: options.allowCode,
      confirm:
        interactive && io.readLine
          ? async (prompt) => {
              const ans = await io.readLine!(prompt);
              return ans !== null && /^(?:y|yes)$/i.test(ans.trim());
            }
          : undefined,
      onPackageError: (entry, reason) => {
        io.error(`Warning: skipping "${entry.dir}": ${reason}`);
        skippedCode.add(entry);
      },
    });
    if (skippedCode.size > 0) {
      loaded = loaded.filter((e) => !skippedCode.has(e));
    }

    const dirByPkg = new Map(
      loaded
        .filter((e) => e.pkg.info)
        .map((e) => [e.pkg.info!.id, e.dir] as const),
    );
    const loadedPackages = loaded.map((e) => e.pkg);

    if (options.savePath) saveLock = lockFile(options.savePath);

    const models = options.models ?? resolvePlayModels(options);
    const gameId = options.savePath ? path.basename(options.savePath) : "play";
    const store = options.savePath
      ? jsonlStore(options.savePath)
      : ephemeralStore();

    let game: Game;
    try {
      game = await openGame({
        id: gameId,
        packages: loadedPackages,
        code,
        store,
        models,
        language: options.language,
      });
    } catch (err) {
      const worldErrors = worldEntry.pkg.problems.filter(
        (p) => p.level === "error",
      );
      if (worldErrors.length > 0) {
        for (const p of worldErrors) io.error(formatProblem(p, worldEntry.dir));
      }
      io.error(err instanceof Error ? err.message : String(err));
      return { exitCode: 1 };
    }

    const errors = game.library.problems.filter((p) => p.level === "error");
    const worldErrors = errors.filter(
      (p) =>
        worldProblemSet.has(p) ||
        (worldId !== undefined && p.package === worldId) ||
        (worldId === undefined && p.package === undefined),
    );
    if (worldErrors.length > 0) {
      for (const p of worldErrors) {
        io.error(
          formatProblem(
            p,
            p.package ? dirByPkg.get(p.package) : worldEntry.dir,
          ),
        );
      }
      return { exitCode: 1 };
    }
    const worldErrorSet = new Set(worldErrors);
    for (const p of errors) {
      if (worldErrorSet.has(p)) continue;
      io.error(
        formatProblem(p, p.package ? dirByPkg.get(p.package) : undefined),
      );
    }

    const uiLang = pickPlainLanguage(
      options.language ?? worldEntry.pkg.info?.language,
      worldEntry.pkg.info?.name ?? "",
    );
    await handlePendingConsent({
      game,
      loaded,
      agreeFlags: options.agree,
      interactive,
      lang: uiLang,
      io,
    });

    const initialEntries = (await store.read(gameId)).entries;
    const initial = game.view();
    const ui: PlayUI = {
      shownNotices: initial.notices.length,
      seenSeq: initialEntries.at(-1)?.seq ?? 0,
    };
    if (initial.stories.length === 0) {
      await showTurn(await game.start(), game, store, gameId, ui, io);
    } else {
      io.write(`Resumed at turn ${initial.turn}.`);
      const last = initial.stories.at(-1);
      if (last) showStoryAndChoices(last.text, initial.choices, io);
    }

    if (options.say && options.say.length > 0) {
      for (const line of options.say) {
        if (!(await handleLine(line, game, store, gameId, ui, io, false)))
          break;
      }
      return { exitCode: 0 };
    }

    if (!io.readLine) return { exitCode: 0 };
    for (;;) {
      const line = await io.readLine("\n> ");
      if (line === null) break;
      if (!(await handleLine(line, game, store, gameId, ui, io, true))) break;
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

function formatPendingPackage(
  pkg: PendingPackage,
  pkgNames: ReadonlyMap<string, string>,
  lang: PlainLanguage,
): string {
  const zh = lang === "zh";
  const targetsText = pkg.targets
    .map((id) => pkgNames.get(id) ?? id)
    .map((n) => (zh ? `「${n}」` : `"${n}"`))
    .join(zh ? "、" : ", ");
  const head = zh
    ? `扩展「${pkg.name}」（${pkg.id}）会改动${targetsText}：`
    : `Extension "${pkg.name}" (${pkg.id}) modifies ${targetsText}:`;
  const lines = [head];
  pkg.items.forEach((item, i) => {
    const itemLines = item.text.split("\n");
    lines.push(`  ${i + 1}. ${itemLines[0] ?? ""}`);
    for (let j = 1; j < itemLines.length; j++) {
      lines.push(`     ${itemLines[j]}`);
    }
  });
  lines.push(
    pkg.hasCode
      ? zh
        ? "  包含代码（已允许运行）。"
        : "  Contains code (allowed to run)."
      : zh
        ? "  不含代码。"
        : "  No code.",
  );
  return lines.join("\n");
}

interface ConsentParams {
  readonly game: Game;
  readonly loaded: readonly PackageWithDir[];
  readonly agreeFlags?: readonly string[];
  readonly interactive: boolean;
  readonly lang: PlainLanguage;
  readonly io: PlayIO;
}

/** Asks which extension replaces a rule; undefined when nobody answers. */
async function askReplacement(
  conflict: ReplaceConflict,
  { interactive, lang, io }: ConsentParams,
): Promise<string | undefined> {
  const zh = lang === "zh";
  const { options } = conflict;
  if (!interactive || !io.readLine) {
    io.error(
      zh
        ? `多个扩展都要替换「${conflict.targetName}」（${conflict.target}），非交互模式无法选择，相关待启用扩展暂不启用。`
        : `Multiple extensions replace "${conflict.targetName}" (${conflict.target}); cannot choose non-interactively, skipping conflicting pending extensions.`,
    );
    return undefined;
  }
  io.write(
    zh
      ? `多个扩展都要替换「${conflict.targetName}」（${conflict.target}）：`
      : `Multiple extensions replace "${conflict.targetName}" (${conflict.target}):`,
  );
  io.write(zh ? "  原来：" : "  Before:");
  for (const l of conflict.original.split("\n")) io.write(`    ${l}`);
  options.forEach((opt, i) => {
    io.write(`  ${i + 1}. ${opt.packageName}（${opt.package}）`);
    for (const l of opt.text.split("\n")) io.write(`     ${l}`);
  });
  const ans = await io.readLine(
    zh
      ? `请选择要使用哪一个 [1-${options.length}]：`
      : `Choose one [1-${options.length}]: `,
  );
  const pick = options[Number(ans?.trim() || NaN) - 1];
  if (!pick) {
    io.write(
      zh
        ? `未选择「${conflict.targetName}」的替换扩展，相关待启用扩展暂不启用。`
        : `No choice made for "${conflict.targetName}"; conflicting pending extensions stay inactive.`,
    );
  }
  return pick?.package;
}

/** Agrees to `chosen`, asking about clashing replacements; undefined when nothing is left to agree to. */
async function submitChosen(
  pending: PendingConsent,
  chosen: readonly string[],
  activeIds: ReadonlySet<string>,
  params: ConsentParams,
): Promise<AgreeResult | undefined> {
  const { game, loaded, lang, io } = params;
  const needsOf = new Map(
    loaded.flatMap(({ pkg }) =>
      pkg.info ? [[pkg.info.id, pkg.info.needs]] : [],
    ),
  );
  const packages = new Set(chosen);
  // An extension agreed to earlier is held back through what it still needs.
  const holdBack = (id: string, seen = new Set<string>()): boolean => {
    if (activeIds.has(id) || seen.has(id)) return false;
    seen.add(id);
    if (packages.delete(id)) return true;
    return (needsOf.get(id) ?? [])
      .map((need) => holdBack(need, seen))
      .includes(true);
  };
  const replacing: Record<string, string> = {};
  // Questions left open from earlier. Clashes among newly enabled extensions
  // come back from `agree`: only it knows which ones can really be enabled.
  let conflicts = pending.conflicts.filter((c) =>
    c.options.every((o) => activeIds.has(o.package)),
  );
  for (;;) {
    for (const conflict of conflicts) {
      const pick = await askReplacement(conflict, params);
      if (pick !== undefined) {
        replacing[conflict.target] = pick;
        continue;
      }
      const waiting = conflict.options.filter((o) => !activeIds.has(o.package));
      const held = waiting.map((o) => holdBack(o.package));
      // Never submit the same choice twice.
      if (waiting.length > 0 && !held.includes(true)) packages.clear();
    }
    if (packages.size === 0 && Object.keys(replacing).length === 0) return;
    const res = await game.agree(pending, {
      packages: [...packages],
      replacing,
    });
    if (!res.ok && res.reason === "conflict" && res.pending.conflicts.length) {
      pending = res.pending;
      conflicts = [...pending.conflicts];
      continue;
    }
    if (res.ok) {
      const on = new Set(game.library.packages.map((p) => p.id));
      for (const pkg of pending.packages) {
        if (!packages.has(pkg.id) || on.has(pkg.id)) continue;
        io.write(
          lang === "zh"
            ? `「${pkg.name}」要等它依赖的扩展启用以后才会启用。`
            : `"${pkg.name}" stays inactive until the extensions it needs are enabled.`,
        );
      }
    }
    return res;
  }
}

async function handlePendingConsent(params: ConsentParams): Promise<void> {
  const { game, loaded, agreeFlags, interactive, lang, io } = params;
  const zh = lang === "zh";
  const pkgNames = new Map(
    loaded
      .filter((e) => e.pkg.info)
      .map((e) => [e.pkg.info!.id, e.pkg.info!.name] as const),
  );
  const agreedFlagSet = new Set(
    (agreeFlags ?? [])
      .flatMap((raw) => raw.split(","))
      .map((s) => s.trim())
      .filter(Boolean),
  );

  let pending: PendingConsent = game.pending();
  const maxAttempts = Math.max(2, pending.packages.length + 1);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (pending.packages.length === 0 && pending.conflicts.length === 0) break;

    const activeIds = new Set(game.library.packages.map((p) => p.id));
    const chosen: string[] = [];
    for (const pkg of pending.packages) {
      const alreadyActive = activeIds.has(pkg.id);
      io.write(formatPendingPackage(pkg, pkgNames, lang));
      if (agreedFlagSet.has(pkg.id)) {
        chosen.push(pkg.id);
      } else if (interactive && io.readLine && agreeFlags === undefined) {
        const prompt = alreadyActive
          ? zh
            ? `是否同意「${pkg.name}」自动执行上面这些？[y/N] `
            : `Allow "${pkg.name}" to automatically run the above? [y/N] `
          : zh
            ? `是否启用「${pkg.name}」？[y/N] `
            : `Enable "${pkg.name}"? [y/N] `;
        const ans = await io.readLine(prompt);
        if (ans !== null && /^(?:y|yes)$/i.test(ans.trim())) {
          chosen.push(pkg.id);
        } else {
          io.write(
            alreadyActive
              ? zh
                ? `「${pkg.name}」照旧启用，上面这些先不执行。`
                : `"${pkg.name}" stays active; the automatic runs above are skipped for now.`
              : zh
                ? `已停用扩展「${pkg.name}」（${pkg.id}），世界照常运行。`
                : `Skipped extension "${pkg.name}" (${pkg.id}); playing without it.`,
          );
        }
      } else {
        io.write(
          alreadyActive
            ? zh
              ? `「${pkg.name}」照旧启用，上面这些先不执行；加 --agree ${pkg.id} 以同意。`
              : `"${pkg.name}" stays active; the automatic runs above are skipped for now. Pass --agree ${pkg.id} to allow them.`
            : zh
              ? `扩展「${pkg.name}」（${pkg.id}）未同意，暂不启用；加 --agree ${pkg.id} 以启用。`
              : `Extension "${pkg.name}" (${pkg.id}) is inactive without consent; pass --agree ${pkg.id} to enable it.`,
        );
      }
    }

    const res = await submitChosen(pending, chosen, activeIds, params);
    if (!res || res.ok) break;
    if (res.reason === "unsettled") {
      io.write(
        zh
          ? "上一回合尚未结算，本次暂不启用新扩展；继续游戏或使用 /undo 后再启用。"
          : res.message,
      );
      break;
    }
    if (res.reason === "stale" && attempt + 1 < maxAttempts) {
      pending = res.pending;
      continue;
    }
    io.error(res.message);
    break;
  }

  if (agreedFlagSet.size > 0) {
    const activeAfter = new Set(game.library.packages.map((p) => p.id));
    const pendingAfter = new Set(game.pending().packages.map((p) => p.id));
    for (const id of agreedFlagSet) {
      if (activeAfter.has(id) && !pendingAfter.has(id)) continue;
      if (activeAfter.has(id)) {
        io.error(`Warning: --agree package "${id}" changes were not applied.`);
      } else {
        io.error(`Warning: --agree package "${id}" was not enabled.`);
      }
    }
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
  store: GameStore,
  gameId: string,
  ui: PlayUI,
  io: PlayIO,
  recoverErrors: boolean,
): Promise<boolean> {
  const input = raw.trim();
  if (!input) return true;
  if (input === "/quit" || input === "/exit") return false;
  if (input === "/state") {
    const { entries } = await store.read(gameId);
    const full = libraryInPlay(game.library, foldLog(entries));
    showState(game.view(), full, io);
    return true;
  }
  if (input === "/panels") {
    const view = game.view();
    const { entries } = await store.read(gameId);
    const state = foldLog(entries);
    const full = libraryInPlay(game.library, state);
    ui.lastPanels = flattenPanelRows(view.panels).map(({ panel, row }) => ({
      view: panel.view,
      item: row.item,
      name: row.name,
    }));
    showPanels(view.panels, full, state, io);
    return true;
  }
  if (input === "/press" || input.startsWith("/press ")) {
    await handlePress(
      input.slice("/press".length).trim(),
      game,
      store,
      gameId,
      ui,
      io,
    );
    return true;
  }
  if (input === "/log") {
    await showLog(game.library, store, gameId, io);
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
    const { entries } = await store.read(gameId);
    const next = game.view();
    ui.shownNotices = next.notices.length;
    ui.seenSeq = entries.at(-1)?.seq ?? 0;
    if (next.choices.length > 0) showChoices(next.choices, io);
    return true;
  }
  if (input.startsWith("/")) {
    io.write("Commands: /state, /panels, /press <n>, /undo <n>, /log, /quit");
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
    await showTurn(await game.play([{ text }]), game, store, gameId, ui, io);
  } catch (err) {
    // Recovery (`ensureSettled`) may have already persisted `kept.without` before `play` threw.
    try {
      const { entries } = await store.read(gameId);
      showNewWithout(entries, ui, io);
    } catch {
      // Never mask the original turn error if reading the log also fails.
    }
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
  store: GameStore,
  gameId: string,
  ui: PlayUI,
  io: PlayIO,
): Promise<void> {
  showStoryAndChoices(res.story, res.choices, io);
  const settled = await res.settled;
  const { entries } = await store.read(gameId);
  const state = foldLog(entries);
  const full = libraryInPlay(game.library, state);
  const rec = recordsByStory(entries).get(res.turn);
  if (rec) {
    showPublicRecords(rec, full, state, io);
  }
  showNewNotices(game, ui, io);
  showNewWithout(entries, ui, io);
  if (!settled.ok) io.error(`Warning: turn ${res.turn} settled with errors.`);
}

function showNewWithout(
  entries: readonly LogEntry[],
  ui: PlayUI,
  io: PlayIO,
): void {
  for (const entry of entries) {
    if (entry.seq <= ui.seenSeq) continue;
    if (entry.event.type === "kept" && entry.event.without?.length) {
      const { turn, without } = entry.event;
      io.write(
        `  Note: Turn ${turn} was caught up as a summary only, with no further changes recorded (missing: ${without.join(", ")}); use /undo ${turn - 1} to replay it.`,
      );
    }
  }
  ui.seenSeq = entries.at(-1)?.seq ?? ui.seenSeq;
}

function showNewNotices(game: Game, ui: PlayUI, io: PlayIO): void {
  const notices = game.view().notices;
  for (let i = ui.shownNotices; i < notices.length; i++) {
    io.write(`  Notice: ${notices[i]!.text}`);
  }
  ui.shownNotices = notices.length;
}

function flattenPanelRows(
  panels: readonly Panel[],
): { readonly panel: Panel; readonly row: PanelRow }[] {
  const out: { readonly panel: Panel; readonly row: PanelRow }[] = [];
  for (const panel of panels) {
    for (const row of panel.rows) out.push({ panel, row });
  }
  return out;
}

function formatPressRefusal(
  refusal: PressRefusal,
  lacking: readonly GiveShortfall[] | undefined,
  reason: string | undefined,
  library: Library,
  state: GameState,
): string {
  switch (refusal) {
    case "unsettled":
      return "last turn is not settled yet";
    case "stale":
      return "the game moved on; try again";
    case "unconfirmed":
      return "not confirmed by the author yet";
    case "unfinished":
      return "finish all steps first";
    case "used":
      return "already used";
    case "condition":
      return "requirements are not met right now";
    case "lacking": {
      if (!lacking?.length) return "missing required items";
      const parts = lacking.map((s) => {
        const who = holderLabel(s.who, library, state);
        const thing = library.items.get(s.thing)?.name ?? s.thing;
        return `${who} needs ${s.missing} more ${thing}`;
      });
      return `missing items: ${parts.join("; ")}`;
    }
    case "refused":
      return reason ?? "cannot be used right now";
  }
}

function formatButtonStatus(
  button: PanelButton,
  library: Library,
  state: GameState,
): string {
  return button.refusal
    ? formatPressRefusal(
        button.refusal,
        button.lacking,
        button.reason,
        library,
        state,
      )
    : "ready";
}

function showPanels(
  panels: readonly Panel[],
  library: Library,
  state: GameState,
  io: PlayIO,
): void {
  if (panels.length === 0) {
    io.write("No panels.");
    return;
  }
  let num = 0;
  for (const panel of panels) {
    io.write(panel.name);
    if (panel.rows.length === 0) {
      io.write("  (empty)");
      continue;
    }
    for (const row of panel.rows) {
      num++;
      const btn = row.button
        ? ` [${row.button.text}: ${formatButtonStatus(row.button, library, state)}]`
        : "";
      io.write(`  ${num}. ${row.name}${btn}`);
      for (const cell of row.cells) {
        if (cell.field === "name") continue;
        if (cell.kind === "value") {
          io.write(`    ${cell.field}: ${formatValue(cell.value)}`);
        } else if (cell.kind === "effect") {
          io.write(`    ${cell.field}: ${cell.sentence}`);
        } else {
          if (
            cell.done.length === 0 &&
            cell.current === undefined &&
            cell.left === 0
          ) {
            io.write(`    ${cell.field}: (no steps)`);
          }
          for (const done of cell.done) io.write(`    [x] ${done}`);
          if (cell.current !== undefined) io.write(`    [>] ${cell.current}`);
          if (cell.left > 0) {
            io.write(
              `    ... (${cell.left} more ${cell.left === 1 ? "step" : "steps"} left)`,
            );
          }
        }
      }
    }
  }
}

async function handlePress(
  arg: string,
  game: Game,
  store: GameStore,
  gameId: string,
  ui: PlayUI,
  io: PlayIO,
): Promise<void> {
  const rows = flattenPanelRows(game.view().panels);
  const list =
    ui.lastPanels ??
    rows.map(({ panel, row }) => ({
      view: panel.view,
      item: row.item,
      name: row.name,
    }));
  if (list.length === 0) {
    io.error(
      ui.lastPanels !== undefined && rows.length > 0
        ? "No panels were shown yet. Run /panels to see the current list."
        : "No panels available.",
    );
    return;
  }
  const idx = /^\d+$/.test(arg) ? Number(arg) : NaN;
  if (!Number.isInteger(idx) || idx < 1 || idx > list.length) {
    io.error(`Usage: /press <n> (1 to ${list.length})`);
    return;
  }
  const target = list[idx - 1]!;
  const picked = rows.find(
    (r) => r.panel.view === target.view && r.row.item === target.item,
  );
  if (!picked) {
    io.error(
      `Row ${idx} (${target.name}) is no longer on the panel. Run /panels to see the current list.`,
    );
    return;
  }
  if (!picked.row.button) {
    io.error(`Row ${idx} (${picked.row.name}) has no button.`);
    return;
  }

  const beforeLen = (await store.read(gameId)).entries.length;
  const res = await game.press({
    view: picked.panel.view,
    item: picked.row.item,
  });
  const { entries } = await store.read(gameId);
  const state = foldLog(entries);
  const full = libraryInPlay(game.library, state);

  if (!res.ok) {
    io.write(
      `Cannot ${picked.row.button.text} (${picked.row.name}): ${formatPressRefusal(res.refusal, res.lacking, res.reason, full, state)}.`,
    );
    return;
  }
  io.write(`${picked.row.button.text}: ${picked.row.name}`);
  const added = entries.slice(beforeLen);
  const addedRec = recordsByStory(added).get(state.turn);
  if (addedRec) showPublicRecords(addedRec, full, state, io);
  showNewNotices(game, ui, io);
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
    if (rec.without?.length) {
      io.write(
        `  note: summary-only catch-up, no further changes recorded (missing: ${rec.without.join(", ")})`,
      );
    }
    showPublicRecords(rec, full, state, io, true);
  }
}

function formatPublicTrigger(
  tr: StoryTrigger,
  library: Library,
): string | undefined {
  if (tr.status === "reset") return undefined;
  // Trigger/runtime-initiated effects stay hidden so secret `each` triggers or internal runtimes never leak.
  if (tr.basis?.by === "trigger" || tr.basis?.by === "runtime")
    return undefined;
  if (tr.basis?.by === "player") {
    if (tr.status !== "fired") return undefined;
    const dot = tr.trigger.lastIndexOf(".");
    if (dot <= 0) return undefined;
    const item = library.items.get(tr.trigger.slice(0, dot));
    if (!item || item.secret) return undefined;
    return `button ${item.name} (${formatEventBasis(tr.basis)})`;
  }
  const item = library.triggers.get(tr.trigger);
  if (!item || item.secret || !item.event) return undefined;
  const eventPkg = tr.package ?? parseRef(tr.trigger)?.package;
  if (eventPkg !== undefined && eventPkg !== item.package) return undefined;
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
