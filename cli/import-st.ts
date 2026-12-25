import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalLanguage } from "#kernel";
import { packFile, readWorld, worldsFolder } from "./packs.ts";
import { extractPngCard, isPngBuffer } from "./st-png.ts";

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_LORE_ENTRIES = 500;
const PACK_ID = /^[\w-]+$/;
const REGEX_KEY = /^\/.+\/[a-z]*$/i;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

export type ImportOptions = {
  input: string;
  out?: string;
  packsDir?: string;
  lorebook?: string;
  id?: string;
  language?: string;
};

export type ImportResult = {
  id: string;
  title: string;
  outDir: string;
  loreCount: number;
  hasCover: boolean;
  files: string[];
  unsupported: string[];
};

type Rec = Record<string, unknown>;
type LoreEntry = {
  id: string;
  name: string;
  keys: string[];
  text: string;
  always?: boolean;
  about?: string;
  person?: boolean;
  category: "person" | "legend";
};

const isRec = (value: unknown): value is Rec => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const strList = (value: unknown): string[] =>
  Array.isArray(value) ? value.map((item) => str(item)).filter(Boolean) : [];

function slugify(raw: string, fallback: string): string {
  const cleaned = raw
    .normalize("NFKD")
    .replace(/[^\x00-\x7F]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function summarize(text: string, max = 180): string {
  const first = text.replace(/\r\n?/g, "\n").split(/\n\s*\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
  if (first.length <= max) return first;
  return `${first.slice(0, max - 3).trimEnd()}...`;
}

function readSafeFile(filePath: string): Buffer {
  const full = resolve(filePath);
  if (!existsSync(full)) throw new Error(`File not found: ${filePath}`);
  const stat = lstatSync(full);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Expected a regular file: ${filePath}`);
  if (stat.size > MAX_IMPORT_BYTES) throw new Error(`File exceeds ${MAX_IMPORT_BYTES} byte limit: ${filePath}`);
  return readFileSync(full);
}

function decodeUtf8(buf: Buffer, label: string): string {
  try {
    return UTF8_FATAL.decode(buf);
  } catch {
    throw new Error(`Invalid UTF-8 in ${label}`);
  }
}

function builtinWorldIds(): Set<string> {
  const ids = new Set<string>();
  if (!existsSync(worldsFolder)) return ids;
  for (const dir of readdirSync(worldsFolder, { withFileTypes: true })) {
    if (dir.isDirectory() && existsSync(join(worldsFolder, dir.name, "world.json"))) {
      ids.add(dir.name.toLowerCase());
    }
  }
  return ids;
}

function assertSafeOutDir(target: string, stopAt?: string): void {
  const full = resolve(target);
  try {
    const stat = lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Output path is not a regular directory: ${target}`);
    const entries = readdirSync(full);
    if (entries.length > 0) {
      if (entries.includes("world.json")) throw new Error(`Target already contains world.json: ${target}`);
      throw new Error(`Target directory is not empty: ${target}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const bound = stopAt ? dirname(resolve(stopAt)) : undefined;
  let parent = dirname(full);
  while (parent && parent !== dirname(parent)) {
    try {
      const stat = lstatSync(parent);
      if (stat.isSymbolicLink()) throw new Error(`Refusing to write through symbolic link: ${parent}`);
      if (!stat.isDirectory()) throw new Error(`Output parent is not a directory: ${parent}`);
      if (!bound) break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (bound && parent === bound) break;
    parent = dirname(parent);
  }
}

function applyMacros(text: string, charName: string | undefined, unsupported: Set<string>): string {
  let out = text.replace(/\{\{\s*user\s*\}\}|<USER>/gi, "the player");
  if (/\{\{\s*char\s*\}\}|<BOT>/i.test(out)) {
    if (charName) out = out.replace(/\{\{\s*char\s*\}\}|<BOT>/gi, charName);
    else {
      out = out.replace(/\{\{\s*char\s*\}\}|<BOT>/gi, "").replace(/\s{2,}/g, " ").trim();
      unsupported.add("{{char}} / <BOT> macro without a character card (removed)");
    }
  }
  if (/\{\{[^}]+\}\}/.test(out)) {
    out = out.replace(/\{\{[^}]+\}\}/g, "").replace(/[ \t]{2,}/g, " ").trim();
    unsupported.add("executable SillyTavern macros {{...}} (removed)");
  }
  return out;
}

function extractCardData(raw: unknown): Rec | null {
  if (!isRec(raw)) return null;
  if ((raw.spec === "chara_card_v2" || raw.spec === "chara_card_v3") && isRec(raw.data)) return raw.data;
  if (typeof raw.name === "string" && ["description", "personality", "scenario", "first_mes", "mes_example"].some((k) => k in raw)) {
    return raw;
  }
  return null;
}

function extractLoreList(raw: unknown): { name?: string; book?: Rec; entries: Rec[] } | null {
  if (Array.isArray(raw) && raw.every(isRec)) return { entries: raw };
  if (!isRec(raw)) return null;
  if (Array.isArray(raw.entries)) return { name: str(raw.name) || undefined, book: raw, entries: raw.entries.filter(isRec) };
  if (isRec(raw.entries)) {
    const entries = Object.entries(raw.entries)
      .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
      .map(([, value]) => value)
      .filter(isRec);
    return { name: str(raw.name) || undefined, book: raw, entries };
  }
  return null;
}

function collectLore(
  source: { book?: Rec; entries: Rec[] },
  charName: string | undefined,
  usedIds: Set<string>,
  unsupported: Set<string>,
): LoreEntry[] {
  const { book, entries } = source;
  if (book) {
    if (book.scan_depth !== undefined || book.scanDepth !== undefined) unsupported.add("lorebook scan_depth");
    if (book.token_budget !== undefined) unsupported.add("lorebook token_budget");
    if (book.recursive_scanning === true) unsupported.add("lorebook recursive_scanning");
    if (isRec(book.extensions) && Object.keys(book.extensions).length > 0) {
      unsupported.add(`lorebook extensions (${Object.keys(book.extensions).join(", ")})`);
    }
  }

  let disabledCount = 0;
  let emptyCount = 0;
  let keylessCount = 0;
  let regexCount = 0;
  const result: LoreEntry[] = [];

  for (const entry of entries) {
    if (result.length >= MAX_LORE_ENTRIES) {
      unsupported.add(`lorebook entries beyond ${MAX_LORE_ENTRIES} limit (truncated)`);
      break;
    }
    if (entry.enabled === false || entry.disable === true) {
      disabledCount++;
      continue;
    }
    const content = applyMacros(str(entry.content), charName, unsupported);
    if (!content) {
      emptyCount++;
      continue;
    }

    const rawKeys = [...strList(entry.keys), ...strList(entry.key)];
    const literalKeys: string[] = [];
    for (const rawKey of rawKeys) {
      if (REGEX_KEY.test(rawKey)) {
        regexCount++;
        continue;
      }
      const key = applyMacros(rawKey, charName, unsupported);
      if (key && !literalKeys.some((k) => k.toLowerCase() === key.toLowerCase())) literalKeys.push(key);
    }

    const always = entry.constant === true;
    if (!always && literalKeys.length === 0) {
      keylessCount++;
      continue;
    }

    const loreChecks: [boolean, string][] = [
      [strList(entry.secondary_keys).length > 0 || strList(entry.keysecondary).length > 0, "lorebook secondary_keys / selective matching"],
      [entry.use_regex === true || entry.useRegex === true, "lorebook use_regex"],
      [entry.priority !== undefined && entry.priority !== null, "lorebook priority"],
      [entry.position !== undefined || entry.depth !== undefined || entry.role !== undefined, "lorebook prompt position / depth"],
      [entry.insertion_order !== undefined || entry.order !== undefined, "lorebook insertion_order"],
      [entry.useProbability === true || (typeof entry.probability === "number" && entry.probability < 100), "lorebook probability"],
      [Boolean(entry.sticky || entry.cooldown || entry.delay), "lorebook sticky / cooldown / delay"],
      [Boolean(entry.group || entry.groupOverride || entry.useGroupScoring), "lorebook entry groups"],
      [Boolean(entry.preventRecursion || entry.excludeRecursion || entry.delayUntilRecursion), "lorebook recursion controls"],
      [Boolean(entry.vectorized), "lorebook vectorized matching"],
      [entry.case_sensitive === true || entry.caseSensitive === true || entry.matchWholeWords === true, "lorebook case_sensitive / matchWholeWords"],
      [Array.isArray(entry.triggers) && entry.triggers.length > 0, "lorebook triggers"],
      [isRec(entry.characterFilter), "lorebook characterFilter"],
    ];
    for (const [present, label] of loreChecks) if (present) unsupported.add(label);
    if (isRec(entry.extensions) && Object.keys(entry.extensions).length > 0) {
      unsupported.add(`lorebook entry extensions (${Object.keys(entry.extensions).join(", ")})`);
    }

    const rawName = applyMacros(str(entry.name) || str(entry.comment) || literalKeys[0] || `Entry ${result.length + 1}`, charName, unsupported);
    const baseId = slugify(rawName, `lore-${result.length + 1}`);
    let id = baseId;
    for (let n = 2; usedIds.has(id); n++) id = `${baseId}-${n}`;
    usedIds.add(id);

    const extraKeys = literalKeys.filter((k) => k.toLowerCase() !== rawName.toLowerCase());
    result.push({
      id,
      name: rawName,
      keys: extraKeys,
      text: content,
      ...(always ? { always: true } : {}),
      about: summarize(content, 160),
      category: "legend",
    });
  }

  if (disabledCount > 0) unsupported.add(`disabled lorebook entries (${disabledCount} skipped)`);
  if (emptyCount > 0) unsupported.add(`empty lorebook entries (${emptyCount} skipped)`);
  if (keylessCount > 0) unsupported.add(`non-constant lorebook entries without literal keys (${keylessCount} skipped)`);
  if (regexCount > 0) unsupported.add(`regex lorebook keys (${regexCount} omitted)`);
  return result;
}

/** Converts SillyTavern character cards (JSON/PNG) and/or lorebooks into a pure-data V3 world pack. */
export function importSillyTavern(options: ImportOptions): ImportResult {
  const language = canonicalLanguage(options.language ?? "en");
  const primaryBuf = readSafeFile(options.input);
  const unsupported = new Set<string>();
  let coverPng: Buffer | undefined;
  let primaryJson: unknown;

  if (isPngBuffer(primaryBuf)) {
    const extracted = extractPngCard(primaryBuf);
    primaryJson = extracted.cardJson;
    coverPng = extracted.sanitizedPng;
    for (const note of extracted.unsupported) unsupported.add(note);
  } else {
    const text = decodeUtf8(primaryBuf, options.input);
    try {
      primaryJson = JSON.parse(text);
    } catch {
      throw new Error(`Expected a valid JSON or PNG SillyTavern file: ${options.input}`);
    }
  }

  const card = extractCardData(primaryJson);
  const standaloneLore = card ? null : extractLoreList(primaryJson);
  if (!card && !standaloneLore) {
    throw new Error("Input is neither a SillyTavern character card (v1/v2/v3) nor a lorebook");
  }

  let extraLore: { name?: string; book?: Rec; entries: Rec[] } | null = null;
  if (options.lorebook) {
    const loreBuf = readSafeFile(options.lorebook);
    const loreText = decodeUtf8(loreBuf, options.lorebook);
    let parsed: unknown;
    try {
      parsed = JSON.parse(loreText);
    } catch {
      throw new Error(`Invalid lorebook JSON: ${options.lorebook}`);
    }
    extraLore = extractLoreList(parsed);
    if (!extraLore) throw new Error(`Expected a SillyTavern lorebook in ${options.lorebook}`);
  }

  const usedIds = new Set<string>();
  const loreEntries: LoreEntry[] = [];
  let title = "";
  let summary = "";
  const worldSections: string[] = [];
  let charName: string | undefined;

  if (card) {
    charName = str(card.name);
    if (!charName) throw new Error("Character card is missing a non-empty name");
    title = charName;

    const nickname = str(card.nickname);
    const description = applyMacros(str(card.description), charName, unsupported);
    const personality = applyMacros(str(card.personality), charName, unsupported);
    const scenario = applyMacros(str(card.scenario), charName, unsupported);
    const firstMes = applyMacros(str(card.first_mes), charName, unsupported);
    const mesExample = applyMacros(str(card.mes_example), charName, unsupported);
    const systemPrompt = applyMacros(str(card.system_prompt), charName, unsupported);
    const postHistory = applyMacros(str(card.post_history_instructions), charName, unsupported);

    summary = summarize(scenario || description || personality || `Story featuring ${charName}.`, 220);

    if (scenario) worldSections.push(`## Scenario\n\n${scenario}`);
    const bio = [description, personality && `Personality: ${personality}`].filter(Boolean).join("\n\n");
    if (bio) worldSections.push(`## ${charName}\n\n${bio}`);
    if (mesExample) worldSections.push(`## Dialogue Style\n\n${mesExample}`);
    if (systemPrompt || postHistory) {
      const notes = [systemPrompt, postHistory].filter(Boolean).join("\n\n");
      worldSections.push(`## Narration Notes\n\n${notes}`);
      unsupported.add("system_prompt / post_history_instructions (merged as plain world notes)");
    }
    if (firstMes) worldSections.push(`Opening: ${firstMes}`);
    if (worldSections.length === 0) throw new Error("Character card has no usable text content");

    const charId = slugify(charName, "character");
    usedIds.add(charId);
    loreEntries.push({
      id: charId,
      name: charName,
      keys: nickname && nickname.toLowerCase() !== charName.toLowerCase() ? [nickname] : [],
      text: bio || charName,
      always: true,
      about: summarize(description || personality || charName, 160),
      person: true,
      category: "person",
    });

    if (str(card.creator_notes)) unsupported.add("creator_notes (omitted from prompts)");
    if (isRec(card.creator_notes_multilingual) && Object.keys(card.creator_notes_multilingual).length > 0) {
      unsupported.add("creator_notes_multilingual (omitted from prompts)");
    }
    const altGreetings = strList(card.alternate_greetings);
    if (altGreetings.length > 0) unsupported.add(`alternate_greetings (${altGreetings.length} omitted)`);
    const groupGreetings = strList(card.group_only_greetings);
    if (groupGreetings.length > 0) unsupported.add(`group_only_greetings (${groupGreetings.length} omitted)`);
    if (Array.isArray(card.assets) && card.assets.length > 0) unsupported.add(`v3 assets (${card.assets.length} omitted)`);
    if (strList(card.tags).length > 0) unsupported.add("tags");
    if (str(card.creator)) unsupported.add("creator");
    if (str(card.character_version)) unsupported.add("character_version");
    if (Array.isArray(card.source) && card.source.length > 0) unsupported.add("source links");
    if (card.creation_date !== undefined || card.modification_date !== undefined) unsupported.add("creation_date / modification_date");
    if (isRec(card.extensions) && Object.keys(card.extensions).length > 0) {
      unsupported.add(`card extensions (${Object.keys(card.extensions).join(", ")})`);
    }

    const embedded = extractLoreList(card.character_book);
    if (embedded) loreEntries.push(...collectLore(embedded, charName, usedIds, unsupported));
  }

  if (standaloneLore) {
    title = standaloneLore.name || basename(options.input).replace(/\.[^.]+$/, "") || "Imported Lorebook";
    summary = `World imported from SillyTavern lorebook "${title}".`;
    worldSections.push(`Setting: ${title}. Use the lorebook entries as facts when they come up in play.`);
    loreEntries.push(...collectLore(standaloneLore, undefined, usedIds, unsupported));
    if (loreEntries.length === 0) throw new Error("Lorebook contains no usable enabled entries");
  }

  if (extraLore) loreEntries.push(...collectLore(extraLore, charName, usedIds, unsupported));

  const builtins = builtinWorldIds();
  let id: string;
  let outDir: string;
  if (options.id) {
    id = options.id.trim();
    if (!PACK_ID.test(id)) throw new Error(`Invalid pack id "${id}"; use letters, digits, hyphens and underscores`);
    if (builtins.has(id.toLowerCase())) throw new Error(`Pack id "${id}" conflicts with a built-in world; choose a different --id`);
    if (options.out) outDir = join(resolve(options.out), id);
    else if (options.packsDir) outDir = join(resolve(options.packsDir), id);
    else throw new Error("Expected --out <dir> or --packs <dir>");
  } else if (options.out) {
    outDir = resolve(options.out);
    id = basename(outDir);
  } else if (options.packsDir) {
    const base = slugify(title, "imported-world");
    const root = resolve(options.packsDir);
    id = base;
    if (builtins.has(id.toLowerCase())) {
      for (let n = 2; ; n++) {
        const candidate = `${base}-${n}`;
        if (!builtins.has(candidate.toLowerCase()) && !existsSync(join(root, candidate))) {
          id = candidate;
          break;
        }
      }
    }
    outDir = join(root, id);
  } else {
    throw new Error("Expected --out <dir> or --packs <dir>");
  }

  const folderId = basename(outDir);
  if (!PACK_ID.test(folderId)) throw new Error(`Output folder name "${folderId}" must match /^[\\w-]+$/`);
  if (builtins.has(folderId.toLowerCase())) {
    throw new Error(`Pack id "${folderId}" conflicts with a built-in world; choose a different --id or folder name`);
  }
  assertSafeOutDir(outDir, options.out ?? options.packsDir);

  const worldFile = language === "en" ? "world.md" : `world.${language}.md`;
  const loreFile = language === "en" ? "lore.json" : `lore.${language}.json`;

  const manifest = {
    title: { [language]: title },
    summary: { [language]: summary },
    ...(coverPng ? { cover: "cover.png" } : {}),
    main: "official.narrator",
    plugins: ["official.narrator", "official.bookkeeper", "official.lore"],
    settings: {
      "official.narrator": { world: { file: { [language]: worldFile } } },
      "official.lore": { entries: { file: { [language]: loreFile } } },
    },
  };

  const parentDir = dirname(outDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = mkdtempSync(join(parentDir, ".covel-import-"));
  const files = ["world.json", worldFile, loreFile];
  try {
    writeFileSync(join(stageDir, "world.json"), JSON.stringify(manifest, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    writeFileSync(join(stageDir, worldFile), worldSections.join("\n\n") + "\n", { encoding: "utf8", flag: "wx" });
    writeFileSync(join(stageDir, loreFile), JSON.stringify(loreEntries, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    if (coverPng) {
      writeFileSync(join(stageDir, "cover.png"), coverPng, { flag: "wx" });
      files.push("cover.png");
    }
    readWorld(stageDir);
    for (const name of files) packFile(stageDir, name);
    renameSync(stageDir, outDir);
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }

  return {
    id: folderId,
    title,
    outDir,
    loreCount: loreEntries.length,
    hasCover: Boolean(coverPng),
    files,
    unsupported: [...unsupported],
  };
}
