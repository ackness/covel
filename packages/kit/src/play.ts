/**
 * Terminal play runner (`covel play`): loads packages (asking before running
 * code/), locks `--save` while open, shows stories, numbered choices, and
 * public changes with reasons, and supports /state, /panels, /press, /add, /added, /remove, /export, /undo, /log, /quit and --say.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import {
  checkWorldPlayability,
  cleanSingleLine,
  describeActsCharacters,
  extraPackageRejection,
  foldLog,
  libraryInPlay,
  loadPackage,
  MINE,
  NONE,
  openGame,
  parseRef,
  pickPlainLanguage,
  PLAYER,
  type Addition,
  type AgreeResult,
  type AppliedChange,
  type CharacterItem,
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
  type PendingAddition,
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
import { MAX_PACKAGE_FILE_BYTES, readPackageDir } from "./read-dir.js";
import { ephemeralStore, jsonlStore } from "./store.js";
import { turnDisplay, type TurnDisplay } from "./turn-display.js";

export interface PlayIO {
  write(text: string): void;
  error(text: string): void;
  /** Shows text as it comes, without ending the line. Without it, a story shows once it is complete. */
  stream?(text: string): void;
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
  /** Playable character to play as (`--as <id or name>`). */
  readonly playAs?: string;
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
  readonly consent: ConsentParams;
  readonly agreedFlagSet: ReadonlySet<string>;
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
          : extraPackageRejection(pkg, worldId)!,
    };
  }
  const rejection = extraPackageRejection(pkg, worldId);
  if (rejection) return { error: rejection };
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
        interactive && io.readLine ? (prompt) => askYes(prompt, io) : undefined,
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

    const playability = checkWorldPlayability(worldEntry.pkg, game.library);
    if (playability.worldErrors.length > 0) {
      for (const p of playability.worldErrors) {
        io.error(
          formatProblem(
            p,
            p.package ? dirByPkg.get(p.package) : worldEntry.dir,
          ),
        );
      }
      return { exitCode: 1 };
    }
    const worldErrorSet = new Set(playability.worldErrors);
    for (const p of game.library.problems) {
      if (p.level !== "error" || worldErrorSet.has(p)) continue;
      io.error(
        formatProblem(
          p,
          p.file !== undefined && p.package
            ? dirByPkg.get(p.package)
            : undefined,
        ),
      );
    }

    const uiLang = pickPlainLanguage(
      options.language ?? worldEntry.pkg.info?.language,
      worldEntry.pkg.info?.name ?? "",
    );
    const consentParams: ConsentParams = {
      game,
      loaded,
      agreeFlags: options.agree,
      interactive,
      lang: uiLang,
      io,
    };
    const agreedFlagSet = parseAgreeFlags(options.agree);
    await handlePendingConsent(consentParams);

    const initialEntries = (await store.read(gameId)).entries;
    const initial = game.view();
    const ui: PlayUI = {
      shownNotices: initial.notices.length,
      seenSeq: initialEntries.at(-1)?.seq ?? 0,
      consent: consentParams,
      agreedFlagSet,
    };
    if (initial.stories.length === 0) {
      const worldActs = [...game.library.items.values()].filter(
        (i): i is CharacterItem =>
          i.type === "character" && i.package === worldId && Boolean(i.acts),
      );
      if (worldActs.length > 0) {
        const cost = describeActsCharacters(worldActs, uiLang);
        io.write(
          uiLang === "zh" ? `这个世界里：${cost}` : `This world: ${cost}`,
        );
      }
      const character =
        options.playAs ??
        (await chooseCharacter(game.library, worldId, consentParams));
      await showTurn(
        (onProgress) =>
          game.start(character ? { character } : undefined, { onProgress }),
        game,
        store,
        gameId,
        ui,
        io,
      );
    } else {
      io.write(`Resumed at turn ${initial.turn}.`);
      const last = initial.stories.at(-1);
      if (last) {
        io.write(last.text);
        if (initial.choices.length > 0) showChoices(initial.choices, io);
      }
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

/** The world's playable character: the only one, or the one the player picks. */
async function chooseCharacter(
  library: Library,
  worldId: string | undefined,
  { interactive, lang, io }: ConsentParams,
): Promise<string | undefined> {
  const zh = lang === "zh";
  const offered = [...library.items.values()].filter(
    (i): i is CharacterItem =>
      i.type === "character" &&
      i.package === worldId &&
      i.playable &&
      !i.secret,
  );
  let pick = offered.length === 1 ? offered[0] : undefined;
  if (offered.length > 1) {
    io.write(zh ? "可以扮演：" : "You can play:");
    offered.forEach((ch, i) =>
      io.write(`  ${i + 1}. ${cleanSingleLine(ch.name)}（${ch.id}）`),
    );
    if (interactive && io.readLine) {
      const ans = await io.readLine(
        zh
          ? `你扮演谁？[1-${offered.length}，直接回车则谁也不扮演]：`
          : `Who do you play? [1-${offered.length}, or Enter for none of them]: `,
      );
      pick = offered[Number(ans?.trim() || NaN) - 1];
    } else {
      io.write(
        zh
          ? "用 --as <名字> 选一个；这一局谁也不扮演。"
          : "Pick one with --as <name>; this game plays none of them.",
      );
    }
  }
  if (pick) {
    const name = cleanSingleLine(pick.name);
    io.write(zh ? `你扮演：${name}` : `You play: ${name}`);
  }
  return pick?.ref;
}

const askYes = async (prompt: string, io: PlayIO): Promise<boolean> => {
  const ans = await io.readLine!(prompt);
  return ans !== null && /^(?:y|yes)$/i.test(ans.trim());
};

const formatTargets = (names: readonly string[], zh: boolean): string =>
  names.map((n) => (zh ? `「${n}」` : `"${n}"`)).join(zh ? "、" : ", ");

const formatPkgLabel = (
  id: string,
  name: string | undefined,
  zh: boolean,
): string =>
  name && name !== id
    ? zh
      ? `「${name}」（${id}）`
      : `"${name}" (${id})`
    : zh
      ? `「${id}」`
      : `"${id}"`;

function pushIndentedItems(
  lines: string[],
  items: readonly string[],
  numbered: boolean,
): void {
  items.forEach((text, i) => {
    const parts = text.split("\n");
    lines.push(
      numbered ? `  ${i + 1}. ${parts[0] ?? ""}` : `  - ${parts[0] ?? ""}`,
    );
    const pad = numbered ? "     " : "    ";
    for (let j = 1; j < parts.length; j++) lines.push(`${pad}${parts[j]}`);
  });
}

async function askAutoRunConsent(
  pkg: PendingPackage,
  zh: boolean,
  io: PlayIO,
): Promise<boolean> {
  const ok = await askYes(
    zh
      ? `是否同意「${pkg.name}」自动执行上面这些？[y/N] `
      : `Allow "${pkg.name}" to automatically run the above? [y/N] `,
    io,
  );
  if (!ok) {
    io.write(
      zh
        ? `「${pkg.name}」照旧启用，上面这些先不执行。`
        : `"${pkg.name}" stays active; the automatic runs above are skipped for now.`,
    );
  }
  return ok;
}

function formatPendingPackage(
  pkg: PendingPackage,
  lang: PlainLanguage,
): string {
  const zh = lang === "zh";
  const targetsText = formatTargets(pkg.targetNames, zh);
  const lines = [
    pkg.targetNames.length > 0
      ? zh
        ? `扩展「${pkg.name}」（${pkg.id}）会改动${targetsText}：`
        : `Extension "${pkg.name}" (${pkg.id}) modifies ${targetsText}:`
      : zh
        ? `插件「${pkg.name}」（${pkg.id}）启用前需要同意：`
        : `Plugin "${pkg.name}" (${pkg.id}) needs consent before enabling:`,
  ];
  pushIndentedItems(
    lines,
    pkg.items.map((item) => item.text),
    true,
  );
  for (const note of pkg.notes) lines.push(`  ${note}`);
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
        ? `多个扩展都要替换「${conflict.targetName}」，非交互模式无法选择，相关待启用扩展暂不启用。`
        : `Multiple extensions replace "${conflict.targetName}"; cannot choose non-interactively, skipping conflicting pending extensions.`,
    );
    return undefined;
  }
  io.write(
    zh
      ? `多个扩展都要替换「${conflict.targetName}」：`
      : `Multiple extensions replace "${conflict.targetName}":`,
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

function parseAgreeFlags(agreeFlags?: readonly string[]): Set<string> {
  return new Set(
    (agreeFlags ?? [])
      .flatMap((raw) => raw.split(","))
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/** Agrees to `chosen`, asking about clashing replacements; undefined when nothing is left to agree to. */
async function submitChosen(
  pending: PendingConsent,
  chosen: readonly string[],
  activeIds: ReadonlySet<string>,
  params: ConsentParams,
): Promise<AgreeResult | undefined> {
  const { game, loaded, lang, io } = params;
  const zh = lang === "zh";
  const needsOf = new Map(
    loaded.flatMap(({ pkg }) =>
      pkg.info ? [[pkg.info.id, pkg.info.needs]] : [],
    ),
  );
  const pkgNameOf = new Map<string, string>(
    loaded.flatMap(({ pkg }) =>
      pkg.info ? [[pkg.info.id, pkg.info.name]] : [],
    ),
  );
  for (const p of pending.packages) {
    if (!pkgNameOf.has(p.id)) pkgNameOf.set(p.id, p.name);
  }
  const packages = new Set(chosen);
  // An extension agreed to earlier is held back through what it still needs.
  const holdBack = (
    id: string,
    seen = new Set<string>(),
    heldIds: string[] = [],
  ): string[] => {
    if (activeIds.has(id) || seen.has(id)) return heldIds;
    seen.add(id);
    if (packages.delete(id)) {
      heldIds.push(id);
      return heldIds;
    }
    for (const need of needsOf.get(id) ?? []) holdBack(need, seen, heldIds);
    return heldIds;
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
      const heldIds = [...new Set(waiting.flatMap((o) => holdBack(o.package)))];
      if (waiting.length > 0 && heldIds.length === 0 && packages.size > 0) {
        // Never submit the same choice twice.
        heldIds.push(...packages);
        packages.clear();
      }
      if (heldIds.length > 0) {
        const clashNames = conflict.options
          .map((o) => formatPkgLabel(o.package, o.packageName, zh))
          .join(zh ? "和" : " and ");
        const heldNames = heldIds
          .map((id) => formatPkgLabel(id, pkgNameOf.get(id), zh))
          .join(zh ? "、" : ", ");
        io.error(
          zh
            ? `为了避免${clashNames}在替换「${conflict.targetName}」时冲突，暂不启用${heldNames}。`
            : `To avoid a conflict between ${clashNames} over replacing "${conflict.targetName}", holding back ${heldNames}.`,
        );
      }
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
          zh
            ? `「${pkg.name}」要等它依赖的扩展启用以后才会启用。`
            : `"${pkg.name}" stays inactive until the extensions it needs are enabled.`,
        );
      }
    }
    return res;
  }
}

async function handlePendingConsent(params: ConsentParams): Promise<void> {
  const { game, agreeFlags, interactive, lang, io } = params;
  const zh = lang === "zh";
  const agreedFlagSet = parseAgreeFlags(agreeFlags);

  let pending: PendingConsent = game.pending();
  const maxAttempts = Math.max(2, pending.packages.length + 1);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (pending.packages.length === 0 && pending.conflicts.length === 0) break;

    const activeIds = new Set(game.library.packages.map((p) => p.id));
    const chosen: string[] = [];
    for (const pkg of pending.packages) {
      const alreadyActive = activeIds.has(pkg.id);
      io.write(formatPendingPackage(pkg, lang));
      if (agreedFlagSet.has(pkg.id)) {
        chosen.push(pkg.id);
      } else if (interactive && io.readLine && agreeFlags === undefined) {
        if (alreadyActive) {
          if (await askAutoRunConsent(pkg, zh, io)) chosen.push(pkg.id);
        } else if (
          await askYes(
            zh
              ? `是否启用「${pkg.name}」？[y/N] `
              : `Enable "${pkg.name}"? [y/N] `,
            io,
          )
        ) {
          chosen.push(pkg.id);
        } else {
          io.write(
            zh
              ? `已停用「${pkg.name}」（${pkg.id}），世界照常运行。`
              : `Skipped "${pkg.name}" (${pkg.id}); playing without it.`,
          );
        }
      } else {
        io.write(
          alreadyActive
            ? zh
              ? `「${pkg.name}」照旧启用，上面这些先不执行；加 --agree ${pkg.id} 以同意。`
              : `"${pkg.name}" stays active; the automatic runs above are skipped for now. Pass --agree ${pkg.id} to allow them.`
            : zh
              ? `「${pkg.name}」（${pkg.id}）未同意，暂不启用；加 --agree ${pkg.id} 以启用。`
              : `"${pkg.name}" (${pkg.id}) is inactive without consent; pass --agree ${pkg.id} to enable it.`,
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
      // `--agree mine` is used by non-interactive `/add` later in the session.
      if (id === MINE && !activeAfter.has(id) && !pendingAfter.has(id))
        continue;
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
  if (input === "/add" || input.startsWith("/add ")) {
    await handleAdd(input.slice("/add".length).trim(), game, ui, io);
    return true;
  }
  if (input === "/added") {
    showAdded(game.additions(), ui.consent.lang, io);
    return true;
  }
  if (input === "/remove" || input.startsWith("/remove ")) {
    await handleRemove(input.slice("/remove".length).trim(), game, ui, io);
    return true;
  }
  if (input === "/export" || input.startsWith("/export ")) {
    handleExport(input.slice("/export".length).trim(), game, ui, io);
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
    io.write(
      "Commands: /state, /panels, /press <n>, /add <text>, /added, /remove <n>, /export <dir>, /undo <n>, /log, /quit",
    );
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
      (onProgress) => game.play([{ text }], { onProgress }),
      game,
      store,
      gameId,
      ui,
      io,
    );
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
  run: (onProgress: TurnDisplay["onProgress"]) => Promise<TurnResult>,
  game: Game,
  store: GameStore,
  gameId: string,
  ui: PlayUI,
  io: PlayIO,
): Promise<void> {
  const display = turnDisplay(io, ui.consent.lang);
  const read = async (turn: number) => {
    const { entries } = await store.read(gameId);
    const state = foldLog(entries);
    const full = libraryInPlay(game.library, state);
    return { entries, state, full, rec: recordsByStory(entries).get(turn) };
  };
  let res: TurnResult;
  try {
    res = await run(display.onProgress);
    const pre = await read(res.turn);
    display.finish(
      (pre.rec?.said ?? []).flatMap(({ character, text }) => {
        const ch = pre.full.items.get(character);
        return ch && !ch.secret ? [{ character, name: ch.name, text }] : [];
      }),
      res.story,
    );
  } catch (err) {
    display.stop();
    throw err;
  }
  if (res.choices.length > 0) showChoices(res.choices, io);
  const settled = await res.settled;
  const { entries, state, full, rec } = await read(res.turn);
  if (rec) showPublicRecords(rec, full, state, io);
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

function formatAdditionManifest(
  proposal: PendingAddition,
  lang: PlainLanguage,
): string {
  const zh = lang === "zh";
  const lines: string[] = [];
  if (proposal.added.length > 0) {
    lines.push(zh ? "将会新增：" : "Will add:");
    pushIndentedItems(lines, proposal.added, false);
  }
  const minePkg = proposal.pending.packages.find((p) => p.id === MINE);
  if (minePkg) {
    const targetsText = formatTargets(minePkg.targetNames, zh);
    lines.push(
      zh
        ? `${proposal.added.length > 0 ? "同时会" : "会"}改动${targetsText}：`
        : `${proposal.added.length > 0 ? "Also modifies" : "Modifies"} ${targetsText}:`,
    );
    pushIndentedItems(
      lines,
      minePkg.items.map((item) => item.text),
      true,
    );
    for (const note of minePkg.notes) lines.push(`  ${note}`);
  }
  lines.push(zh ? "  不含代码。" : "  No code.");
  for (const otherPkg of proposal.pending.packages) {
    if (otherPkg.id === MINE) continue;
    lines.push(formatPendingPackage(otherPkg, lang));
  }
  return lines.join("\n");
}

async function handleAdd(
  sentence: string,
  game: Game,
  ui: PlayUI,
  io: PlayIO,
): Promise<void> {
  const { consent, agreedFlagSet } = ui;
  const { lang, interactive } = consent;
  const zh = lang === "zh";
  if (!sentence) {
    io.write(zh ? "用法：/add <一句话>" : "Usage: /add <what to add>");
    return;
  }

  const proposed = await game.proposeAddition(sentence);
  if (!proposed.ok) {
    io.write(proposed.message);
    return;
  }

  let proposal = proposed.proposal;
  io.write(formatAdditionManifest(proposal, lang));

  if (!interactive || !io.readLine) {
    if (!agreedFlagSet.has(MINE)) {
      io.write(
        zh
          ? "非交互模式未添加；如需自动同意，请加上 --agree mine。"
          : "Not added in non-interactive mode; pass --agree mine to agree automatically.",
      );
      return;
    }
    const chosen = proposal.pending.packages
      .filter((p) => p.id === MINE || agreedFlagSet.has(p.id))
      .map((p) => p.id);
    const res = await game.agreeAddition(proposal, { packages: chosen });
    if (res.ok) {
      io.write(
        zh
          ? `已添加（#${proposal.addition.n}），下一回合生效。`
          : `Added (#${proposal.addition.n}); takes effect next turn.`,
      );
    } else if (res.reason === "conflict") {
      for (const conflict of res.conflicts) {
        await askReplacement(conflict, consent);
      }
    } else {
      io.error(res.message);
    }
    return;
  }

  for (let attempt = 0; attempt < 4; attempt++) {
    if (
      !(await askYes(
        zh ? "是否添加？[y/N] " : "Add this to the game? [y/N] ",
        io,
      ))
    ) {
      io.write(zh ? "未添加。" : "Not added.");
      return;
    }

    const chosen: string[] = proposal.pending.packages.some(
      (p) => p.id === MINE,
    )
      ? [MINE]
      : [];
    for (const otherPkg of proposal.pending.packages) {
      if (otherPkg.id === MINE) continue;
      if (await askAutoRunConsent(otherPkg, zh, io)) chosen.push(otherPkg.id);
    }

    // Submit actual chosen packages first; only ask when the kernel reports real active conflicts.
    const replacing: Record<string, string> = {};
    let conflicts: readonly ReplaceConflict[] = [];
    let staleNext: PendingAddition | undefined;
    for (;;) {
      for (const conflict of conflicts) {
        const pick = await askReplacement(conflict, consent);
        if (pick === undefined) {
          io.write(
            zh
              ? "未选择替换扩展，未添加。"
              : "No replacement chosen; not added.",
          );
          return;
        }
        replacing[conflict.target] = pick;
      }
      const res = await game.agreeAddition(proposal, {
        packages: chosen,
        replacing,
      });
      if (res.ok) {
        io.write(
          zh
            ? `已添加（#${proposal.addition.n}），下一回合生效。`
            : `Added (#${proposal.addition.n}); takes effect next turn.`,
        );
        return;
      }
      if (res.reason === "conflict" && res.conflicts.length > 0) {
        conflicts = res.conflicts;
        continue;
      }
      if (res.reason === "stale" && res.proposal) {
        io.write(res.message);
        staleNext = res.proposal;
        break;
      }
      io.write(res.message);
      return;
    }
    if (!staleNext) return;
    proposal = staleNext;
    io.write(formatAdditionManifest(proposal, lang));
  }
}

function showAdded(
  additions: readonly Addition[],
  lang: PlainLanguage,
  io: PlayIO,
): void {
  const zh = lang === "zh";
  if (additions.length === 0) {
    io.write(zh ? "这一局还没有自己加过内容。" : "No mid-game additions.");
    return;
  }
  for (const a of additions) {
    const names = a.items
      .filter((it) => it.type !== "rule")
      .map((it) =>
        typeof it.name === "string" && it.name.trim()
          ? cleanSingleLine(it.name)
          : typeof it.id === "string"
            ? it.id
            : "",
      )
      .filter(Boolean);
    const note = cleanSingleLine(a.note);
    const label = names.length > 0 ? names.join(zh ? "、" : ", ") : note;
    io.write(
      note && label !== note
        ? `${a.n}. ${label} — ${note}`
        : `${a.n}. ${label}`,
    );
  }
}

async function handleRemove(
  arg: string,
  game: Game,
  ui: PlayUI,
  io: PlayIO,
): Promise<void> {
  const zh = ui.consent.lang === "zh";
  const n = /^\d+$/.test(arg) ? Number(arg) : NaN;
  if (!Number.isInteger(n) || n < 1) {
    io.write(zh ? "用法：/remove <编号>" : "Usage: /remove <n>");
    return;
  }
  const res = await game.removeAddition(n);
  if (res.ok) {
    io.write(
      zh
        ? `已去掉 #${n}，下一回合生效。`
        : `Removed #${n}; takes effect next turn.`,
    );
  } else {
    io.write(res.message);
  }
}

function handleExport(
  rawDir: string,
  game: Game,
  ui: PlayUI,
  io: PlayIO,
): void {
  const zh = ui.consent.lang === "zh";
  if (!rawDir) {
    io.write(zh ? "用法：/export <目录>" : "Usage: /export <dir>");
    return;
  }
  const targetDir = path.resolve(rawDir);
  if (existsSync(targetDir)) {
    io.write(
      zh
        ? `目录已存在，未覆盖：${rawDir}`
        : `Directory already exists (not overwritten): ${rawDir}`,
    );
    return;
  }
  const exportId = path.basename(targetDir);
  const res = game.exportMine(exportId);
  if (!res.ok) {
    io.write(res.error);
    return;
  }
  const oversized = [...res.files.entries()]
    .map(([relPath, content]) => ({
      relPath,
      bytes: Buffer.byteLength(content, "utf8"),
    }))
    .filter((f) => f.bytes > MAX_PACKAGE_FILE_BYTES);
  if (oversized.length > 0) {
    const detail = oversized
      .map((f) =>
        zh
          ? `${f.relPath}（${f.bytes} 字节）`
          : `${f.relPath} (${f.bytes} bytes)`,
      )
      .join(zh ? "、" : ", ");
    io.error(
      zh
        ? `导出失败：${detail} 超过了单文件 ${MAX_PACKAGE_FILE_BYTES} 字节（1 MB）的上限，未创建目录。`
        : `Export failed: ${detail} exceeds the ${MAX_PACKAGE_FILE_BYTES}-byte (1 MB) limit; directory not created.`,
    );
    return;
  }
  try {
    mkdirSync(path.dirname(targetDir), { recursive: true });
    mkdirSync(targetDir);
    for (const [relPath, content] of res.files) {
      writeFileSync(path.join(targetDir, relPath), content, "utf8");
    }
  } catch (err) {
    io.error(
      zh
        ? `导出失败（${rawDir}）：${err instanceof Error ? err.message : String(err)}`
        : `Export failed (${rawDir}): ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }
  io.write(
    zh
      ? `已导出扩展「${res.id}」到 ${rawDir}（package.yaml、items.yaml、covel.lock.yaml）。`
      : `Exported extension "${res.id}" to ${rawDir} (package.yaml, items.yaml, covel.lock.yaml).`,
  );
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
      .map((a) =>
        [a.text.trim(), ...(a.speech ?? []).map((s) => `"${s.words}"`)]
          .filter(Boolean)
          .join(" "),
      )
      .filter(Boolean)
      .join(" / ");
    io.write(
      action ? `Turn ${rec.turn}: ${action}` : `Turn ${rec.turn}: (opening)`,
    );
    for (const s of rec.said) {
      const ch = full.items.get(s.character);
      if (!ch || ch.secret) continue;
      io.write(`  ${ch.name}: ${s.text}`);
    }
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
      ...(process.stdout.isTTY
        ? { stream: (text: string) => void process.stdout.write(text) }
        : {}),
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
