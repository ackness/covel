import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalLanguage } from "#kernel";
import { packFile, readWorld, worldsFolder } from "./packs.ts";
import { extractPngCard, isPngBuffer } from "./st-png.ts";

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_LORE_ENTRIES = 500;
const MAX_GREETINGS = 100;
const PACK_ID = /^[\w-]+$/;
const FORBIDDEN_IDS = new Set(["__proto__", "constructor", "prototype"]);
const validPackId = (id: string) => PACK_ID.test(id) && !FORBIDDEN_IDS.has(id.toLowerCase());
const REGEX_KEY = /^\/.+\/[a-z]*$/i;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

export type ImportOptions = { input: string; out?: string; packsDir?: string; lorebook?: string; id?: string; language?: string };
export type ImportResult = { id: string; title: string; outDir: string; loreCount: number; hasCover: boolean; files: string[]; unsupported: string[] };

type Rec = Record<string, unknown>;
type LoreEntry = {
  id: string; name: string; keys: string[]; secondaryKeys?: string[]; caseSensitive?: boolean;
  priority?: number; tags?: string[]; text: string; always?: boolean; about?: string;
  person?: boolean; category: "person" | "legend"; image?: { image: string };
};

const isRec = (value: unknown): value is Rec => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const strList = (value: unknown): string[] => (Array.isArray(value) ? value.map(str).filter(Boolean) : []);
const keyNorm = (value: string, caseSensitive: boolean) => (caseSensitive ? value : value.toLowerCase());
const dedupeText = (items: readonly string[], charName: string | undefined, unsupported: Set<string>, skipRegex?: () => void, caseSensitive = false) => {
  const out: string[] = [], seen = new Set<string>();
  for (const raw of items) {
    if (skipRegex && REGEX_KEY.test(raw)) { skipRegex(); continue; }
    const val = applyMacros(raw, charName, unsupported);
    const norm = keyNorm(val, caseSensitive);
    if (val && !seen.has(norm)) { seen.add(norm); out.push(val); }
  }
  return out;
};
const slugify = (raw: string, fallback: string) =>
  raw.normalize("NFKD").replace(/[^\x00-\x7F]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || fallback;
const summarize = (text: string, max = 180) => {
  const first = text.replace(/\r\n?/g, "\n").split(/\n\s*\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
  return first.length <= max ? first : `${first.slice(0, max - 3).trimEnd()}...`;
};

function readSafeFile(filePath: string): Buffer {
  const full = resolve(filePath);
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(full); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`File not found: ${filePath}`);
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Expected a regular file: ${filePath}`);
  if (stat.size > MAX_IMPORT_BYTES) throw new Error(`File exceeds ${MAX_IMPORT_BYTES} byte limit: ${filePath}`);
  return readFileSync(full);
}

const decodeUtf8 = (buf: Buffer, label: string) => { try { return UTF8_FATAL.decode(buf); } catch { throw new Error(`Invalid UTF-8 in ${label}`); } };
const builtinWorldIds = () =>
  new Set(existsSync(worldsFolder) ? readdirSync(worldsFolder, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(worldsFolder, d.name, "world.json"))).map((d) => d.name.toLowerCase()) : []);

function assertSafeOutDir(target: string, stopAt?: string): void {
  const full = resolve(target);
  try {
    const stat = lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Output path is not a regular directory: ${target}`);
    const entries = readdirSync(full);
    if (entries.length > 0) throw new Error(entries.includes("world.json") ? `Target already contains world.json: ${target}` : `Target directory is not empty: ${target}`);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const bound = stopAt ? dirname(resolve(stopAt)) : undefined;
  for (let parent = dirname(full); parent && parent !== dirname(parent); parent = dirname(parent)) {
    try {
      const stat = lstatSync(parent);
      if (stat.isSymbolicLink()) throw new Error(`Refusing to write through symbolic link: ${parent}`);
      if (!stat.isDirectory()) throw new Error(`Output parent is not a directory: ${parent}`);
      if (!bound) break;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (bound && parent === bound) break;
  }
}

function applyMacros(text: string, charName: string | undefined, unsupported: Set<string>): string {
  let out = text.replace(/\{\{\s*user\s*\}\}|<USER>/gi, "the player");
  if (/\{\{\s*char\s*\}\}|<BOT>/i.test(out)) {
    if (charName) out = out.replace(/\{\{\s*char\s*\}\}|<BOT>/gi, charName);
    else { out = out.replace(/\{\{\s*char\s*\}\}|<BOT>/gi, "").replace(/\s{2,}/g, " ").trim(); unsupported.add("{{char}} / <BOT> macro without a character card (removed)"); }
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
  return typeof raw.name === "string" && ["description", "personality", "scenario", "first_mes", "mes_example"].some((k) => k in raw) ? raw : null;
}

function extractLoreList(raw: unknown): { name?: string; book?: Rec; entries: Rec[] } | null {
  if (Array.isArray(raw) && raw.every(isRec)) return { entries: raw };
  if (!isRec(raw)) return null;
  if (Array.isArray(raw.entries)) return { name: str(raw.name) || undefined, book: raw, entries: raw.entries.filter(isRec) };
  if (isRec(raw.entries)) {
    const entries = Object.entries(raw.entries).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true })).map(([, v]) => v).filter(isRec);
    return { name: str(raw.name) || undefined, book: raw, entries };
  }
  return null;
}

function collectLore(source: { book?: Rec; entries: Rec[] }, charName: string | undefined, usedIds: Set<string>, unsupported: Set<string>): LoreEntry[] {
  const { book, entries } = source;
  if (book) {
    if (book.scan_depth !== undefined || book.scanDepth !== undefined) unsupported.add("lorebook scan_depth");
    if (book.token_budget !== undefined) unsupported.add("lorebook token_budget");
    if (book.recursive_scanning === true) unsupported.add("lorebook recursive_scanning");
    if (isRec(book.extensions) && Object.keys(book.extensions).length > 0) unsupported.add(`lorebook extensions (${Object.keys(book.extensions).join(", ")})`);
  }
  let disabledCount = 0, emptyCount = 0, keylessCount = 0, regexCount = 0;
  const result: LoreEntry[] = [];
  for (const entry of entries) {
    if (result.length >= MAX_LORE_ENTRIES) { unsupported.add(`lorebook entries beyond ${MAX_LORE_ENTRIES} limit (truncated)`); break; }
    if (entry.enabled === false || entry.disable === true) { disabledCount++; continue; }
    const content = applyMacros(str(entry.content), charName, unsupported);
    if (!content) { emptyCount++; continue; }
    const caseSensitive = entry.case_sensitive === true || entry.caseSensitive === true;
    const literalKeys = dedupeText([...strList(entry.keys), ...strList(entry.key)], charName, unsupported, () => { regexCount++; }, caseSensitive);
    const secondaryKeys = dedupeText([...strList(entry.secondary_keys), ...strList(entry.keysecondary)], charName, unsupported, () => { regexCount++; }, caseSensitive);
    const priority = typeof entry.priority === "number" && Number.isFinite(entry.priority) ? Math.trunc(entry.priority) : undefined;
    const tags = dedupeText(strList(entry.tags), charName, unsupported);
    const always = entry.constant === true;
    if (!always && literalKeys.length === 0) { keylessCount++; continue; }
    const loreChecks: [boolean, string][] = [
      [entry.use_regex === true || entry.useRegex === true, "lorebook use_regex"],
      [entry.position !== undefined || entry.depth !== undefined || entry.role !== undefined, "lorebook prompt position / depth"],
      [entry.insertion_order !== undefined || entry.order !== undefined, "lorebook insertion_order"],
      [entry.useProbability === true || (typeof entry.probability === "number" && entry.probability < 100), "lorebook probability"],
      [Boolean(entry.sticky || entry.cooldown || entry.delay), "lorebook sticky / cooldown / delay"],
      [Boolean(entry.group || entry.groupOverride || entry.useGroupScoring), "lorebook entry groups"],
      [Boolean(entry.preventRecursion || entry.excludeRecursion || entry.delayUntilRecursion), "lorebook recursion controls"],
      [Boolean(entry.vectorized), "lorebook vectorized matching"],
      [entry.matchWholeWords === true, "lorebook matchWholeWords"],
      [Array.isArray(entry.triggers) && entry.triggers.length > 0, "lorebook triggers"],
      [isRec(entry.characterFilter), "lorebook characterFilter"],
    ];
    for (const [present, label] of loreChecks) if (present) unsupported.add(label);
    if (isRec(entry.extensions) && Object.keys(entry.extensions).length > 0) unsupported.add(`lorebook entry extensions (${Object.keys(entry.extensions).join(", ")})`);
    const rawName = applyMacros(str(entry.name) || str(entry.comment) || literalKeys[0] || `Entry ${result.length + 1}`, charName, unsupported);
    const baseId = slugify(rawName, `lore-${result.length + 1}`);
    let id = baseId;
    for (let n = 2; usedIds.has(id); n++) id = `${baseId}-${n}`;
    usedIds.add(id);
    const nameNorm = keyNorm(rawName, caseSensitive);
    result.push({
      id, name: rawName, keys: literalKeys.filter((k) => keyNorm(k, caseSensitive) !== nameNorm),
      ...(secondaryKeys.length > 0 ? { secondaryKeys } : {}),
      ...(caseSensitive ? { caseSensitive: true } : {}),
      ...(priority !== undefined && priority !== 0 ? { priority } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      text: content, ...(always ? { always: true } : {}), about: summarize(content, 160), category: "legend",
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
  const language = canonicalLanguage(options.language ?? "en"), primaryBuf = readSafeFile(options.input), unsupported = new Set<string>();
  let coverPng: Buffer | undefined, primaryJson: unknown;
  if (isPngBuffer(primaryBuf)) {
    const extracted = extractPngCard(primaryBuf);
    primaryJson = extracted.cardJson;
    coverPng = extracted.sanitizedPng;
    for (const note of extracted.unsupported) unsupported.add(note);
  } else {
    const text = decodeUtf8(primaryBuf, options.input);
    try { primaryJson = JSON.parse(text); } catch { throw new Error(`Expected a valid JSON or PNG SillyTavern file: ${options.input}`); }
  }
  const card = extractCardData(primaryJson), standaloneLore = card ? null : extractLoreList(primaryJson);
  if (!card && !standaloneLore) throw new Error("Input is neither a SillyTavern character card (v1/v2/v3) nor a lorebook");

  let extraLore: { name?: string; book?: Rec; entries: Rec[] } | null = null;
  if (options.lorebook) {
    const loreText = decodeUtf8(readSafeFile(options.lorebook), options.lorebook);
    let parsed: unknown;
    try { parsed = JSON.parse(loreText); } catch { throw new Error(`Invalid lorebook JSON: ${options.lorebook}`); }
    extraLore = extractLoreList(parsed);
    if (!extraLore) throw new Error(`Expected a SillyTavern lorebook in ${options.lorebook}`);
  }

  const usedIds = new Set<string>(), loreEntries: LoreEntry[] = [], worldSections: string[] = [];
  let title = "", summary = "", charName: string | undefined;
  let openingQuestions: { id: string; title: string; options: { id: string; name: string; about: string; tell: string }[] }[] | undefined;
  let sceneSettings: { cast: { id: string; name: string; aliases?: string[]; about?: string; image: { image: string } }[]; start: { present: string[] } } | undefined;

  if (card) {
    charName = str(card.name);
    if (!charName) throw new Error("Character card is missing a non-empty name");
    title = charName;
    const m = (k: string) => applyMacros(str(card[k]), charName, unsupported);
    const nickname = str(card.nickname), description = m("description"), personality = m("personality"), scenario = m("scenario");
    const firstMes = m("first_mes"), mesExample = m("mes_example"), systemPrompt = m("system_prompt"), postHistory = m("post_history_instructions");
    summary = summarize(scenario || description || personality || `Story featuring ${charName}.`, 220);
    if (scenario) worldSections.push(`## Scenario\n\n${scenario}`);
    const bio = [description, personality && `Personality: ${personality}`].filter(Boolean).join("\n\n");
    if (bio) worldSections.push(`## ${charName}\n\n${bio}`);
    if (mesExample) worldSections.push(`## Dialogue Style\n\n${mesExample}`);
    if (systemPrompt || postHistory) {
      worldSections.push(`## Narration Notes\n\n${[systemPrompt, postHistory].filter(Boolean).join("\n\n")}`);
      unsupported.add("system_prompt / post_history_instructions (merged as plain world notes)");
    }
    const alt = strList(card.alternate_greetings).map((g) => applyMacros(g, charName, unsupported)).filter(Boolean);
    const allGreetings = [...(firstMes ? [firstMes] : []), ...alt];
    if (allGreetings.length > MAX_GREETINGS) unsupported.add(`alternate_greetings beyond ${MAX_GREETINGS} limit (truncated)`);
    const greetings = allGreetings.slice(0, MAX_GREETINGS);
    if (greetings.length >= 2) {
      openingQuestions = [{
        id: "opening", title: "Opening greeting",
        options: greetings.map((g, i) => ({ id: `greeting-${i + 1}`, name: `Greeting ${i + 1}`, about: summarize(g, 140), tell: `Opening scene: ${g}` })),
      }];
      if (worldSections.length === 0) worldSections.push(`Setting: Story featuring ${charName}.`);
    } else if (greetings.length === 1) {
      worldSections.push(`Opening: ${greetings[0]}`);
    }
    if (worldSections.length === 0) throw new Error("Character card has no usable text content");
    const charId = slugify(charName, "character");
    const charAliases = nickname && nickname.toLowerCase() !== charName.toLowerCase() ? [nickname] : [];
    const charAbout = summarize(description || personality || charName, 160);
    const cardTags = dedupeText(strList(card.tags), charName, unsupported);
    usedIds.add(charId);
    loreEntries.push({
      id: charId, name: charName, keys: charAliases, ...(cardTags.length > 0 ? { tags: cardTags } : {}),
      text: bio || charName, always: true, about: charAbout, person: true, category: "person",
      ...(coverPng ? { image: { image: "cover.png" } } : {}),
    });
    if (coverPng) sceneSettings = { cast: [{ id: charId, name: charName, ...(charAliases.length > 0 ? { aliases: charAliases } : {}), about: charAbout, image: { image: "cover.png" } }], start: { present: [charId] } };
    const grp = strList(card.group_only_greetings);
    const cardNotes: [boolean, string][] = [
      [Boolean(str(card.creator_notes)), "creator_notes (omitted from prompts)"],
      [isRec(card.creator_notes_multilingual) && Object.keys(card.creator_notes_multilingual).length > 0, "creator_notes_multilingual (omitted from prompts)"],
      [grp.length > 0, `group_only_greetings (${grp.length} omitted)`],
      [Array.isArray(card.assets) && card.assets.length > 0, `v3 assets (${Array.isArray(card.assets) ? card.assets.length : 0} omitted)`],
      [Boolean(str(card.creator)), "creator"],
      [Boolean(str(card.character_version)), "character_version"],
      [Array.isArray(card.source) && card.source.length > 0, "source links"],
      [card.creation_date !== undefined || card.modification_date !== undefined, "creation_date / modification_date"],
      [isRec(card.extensions) && Object.keys(card.extensions).length > 0, `card extensions (${isRec(card.extensions) ? Object.keys(card.extensions).join(", ") : ""})`],
    ];
    for (const [present, label] of cardNotes) if (present) unsupported.add(label);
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
  let id: string, outDir: string;
  if (options.id) {
    id = options.id.trim();
    if (!validPackId(id)) throw new Error(`Invalid pack id "${id}"; use letters, digits, hyphens and underscores`);
    if (builtins.has(id.toLowerCase())) throw new Error(`Pack id "${id}" conflicts with a built-in world; choose a different --id`);
    if (options.out) outDir = join(resolve(options.out), id);
    else if (options.packsDir) outDir = join(resolve(options.packsDir), id);
    else throw new Error("Expected --out <dir> or --packs <dir>");
  } else if (options.out) {
    outDir = resolve(options.out);
    id = basename(outDir);
  } else if (options.packsDir) {
    const base = slugify(title, "imported-world"), root = resolve(options.packsDir);
    id = base;
    if (builtins.has(id.toLowerCase()) || FORBIDDEN_IDS.has(id.toLowerCase()) || existsSync(join(root, id)))
      for (let n = 2; ; n++) { const c = `${base}-${n}`; if (!builtins.has(c.toLowerCase()) && !existsSync(join(root, c))) { id = c; break; } }
    outDir = join(root, id);
  } else throw new Error("Expected --out <dir> or --packs <dir>");

  const folderId = basename(outDir);
  if (!validPackId(folderId)) throw new Error(`Output folder name "${folderId}" must be a valid pack id`);
  if (builtins.has(folderId.toLowerCase())) throw new Error(`Pack id "${folderId}" conflicts with a built-in world; choose a different --id or folder name`);
  assertSafeOutDir(outDir, options.out ?? options.packsDir);

  const worldFile = language === "en" ? "world.md" : `world.${language}.md`, loreFile = language === "en" ? "lore.json" : `lore.${language}.json`;
  const manifest = {
    title: { [language]: title }, summary: { [language]: summary }, ...(coverPng ? { cover: "cover.png" } : {}),
    main: "official.narrator", ...(openingQuestions ? { first: "official.character" } : {}),
    plugins: [
      "official.narrator", "official.bookkeeper", "official.lore",
      ...(openingQuestions ? ["official.character"] : []),
      ...(sceneSettings ? ["official.scene"] : []),
    ],
    settings: {
      "official.narrator": { world: { file: { [language]: worldFile } } },
      "official.lore": { entries: { file: { [language]: loreFile } } },
      ...(openingQuestions ? { "official.character": { questions: openingQuestions } } : {}),
      ...(sceneSettings ? { "official.scene": sceneSettings } : {}),
    },
  };
  const parentDir = dirname(outDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = mkdtempSync(join(parentDir, ".covel-import-"));
  const files = ["world.json", worldFile, loreFile];
  try {
    writeFileSync(join(stageDir, "world.json"), `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    writeFileSync(join(stageDir, worldFile), `${worldSections.join("\n\n")}\n`, { encoding: "utf8", flag: "wx" });
    writeFileSync(join(stageDir, loreFile), `${JSON.stringify(loreEntries, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    if (coverPng) { writeFileSync(join(stageDir, "cover.png"), coverPng, { flag: "wx" }); files.push("cover.png"); }
    readWorld(stageDir);
    for (const name of files) packFile(stageDir, name);
    try {
      renameSync(stageDir, outDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EEXIST")) {
        rmdirSync(outDir);
        try { renameSync(stageDir, outDir); } catch (retryErr) { try { mkdirSync(outDir); } catch {} throw retryErr; }
      } else throw err;
    }
  } catch (error) { rmSync(stageDir, { recursive: true, force: true }); throw error; }

  return { id: folderId, title, outDir, loreCount: loreEntries.length, hasCover: Boolean(coverPng), files, unsupported: [...unsupported] };
}
