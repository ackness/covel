/** Public model translations use sparse locale files and declared text fields. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { DEFAULT_LOCALE } from "@covel/shared";
import { commonTextPaths, kernelText, receivers } from "./v2-resolver.js";
import type { PluginCatalogue } from "./validate-world-package.js";
import { isRecord } from "../lib/is-record.js";
import { packageFiles } from "./v2-reader.js";
import { fileExists } from "./session-import/utils.js";

/** One step from a file's root to a text: a key, a list item by id, or by position. */
export type WorldTextStep =
  | string
  | { readonly by: string; readonly value: string | number }
  | { readonly index: number };

export interface WorldTextUnit {
  /** The main file, relative to the world directory. */
  readonly file: string;
  /** Stable id of the unit: `<file>#<pointer>`. */
  readonly id: string;
  readonly steps: readonly WorldTextStep[];
  readonly pointer: string;
  readonly text: string;
  /** The whole file is one text (lore, a prose source). */
  readonly prose?: true;
}

export interface WorldFileTranslationStatus {
  readonly file: string;
  /** The locale file that holds, or would hold, the translations. */
  readonly localeFile: string;
  readonly total: number;
  readonly missing: readonly WorldTextUnit[];
  /**
   * Short texts the language already translates, with their translations:
   * names and terms a later translation must use the same way.
   */
  readonly terms: readonly {
    readonly source: string;
    readonly target: string;
  }[];
  /**
   * Dimension values that read as text and cannot be translated: their
   * schema node is not marked `x-i18n`. Every session shows them as written.
   */
  readonly notTranslatable?: readonly string[];
}

export interface WorldTranslationStatus {
  readonly baseLocale: string;
  readonly locale: string;
  readonly files: readonly WorldFileTranslationStatus[];
}

interface StructuredFile {
  readonly file: string;
  readonly format: "yaml" | "json";
  readonly arrayKeys: readonly string[];
  readonly value: unknown;
  /** A world dimensions file: its schema says what is text. */
  readonly records?: boolean;
  /** Places whose string is never text, whatever it looks like. */
  readonly notText?: ReadonlySet<string>;
}

/**
 * Manifest fields that stay as written in every language. An author's name and
 * a license name look like text, but the manifest takes one string for each,
 * so a translation there would make the file invalid.
 */
const MANIFEST_NOT_TEXT: ReadonlySet<string> = new Set([
  "author.name",
  "license",
  "accentColor",
]);

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const IDENTIFIER_KEYS: ReadonlySet<string> = new Set([
  "id",
  "ids",
  "key",
  "type",
  "kind",
  "category",
  "position",
  "strategy",
  "icon",
  "color",
  "status",
  "slot",
  "schema",
  "path",
  "to",
  "from",
  "source",
  "after",
  "format",
  "mime",
  "filename",
  "file",
  "characterId",
  "sceneId",
  "defaultLocale",
  "preset",
  "plus",
  "packs",
  "requires",
  "version",
  "budgetClass",
  "owner",
  "dimension",
  "attribute",
  "revealed",
  "selected",
  "timing",
  "scope",
]);

function isText(key: string, text: string, baseLocale: string): boolean {
  if (!text.trim()) return false;
  if (/^(zh|ja|ko)([-_]|$)/i.test(baseLocale)) return CJK.test(text);
  if (IDENTIFIER_KEYS.has(key) || key.endsWith("Id") || key.endsWith("Ref"))
    return false;
  return (
    /\p{L}/u.test(text) && (/\s/.test(text.trim()) || /^\p{Lu}/u.test(text))
  );
}

function elementKey(
  items: readonly unknown[],
  keys: readonly string[],
): string | undefined {
  if (items.length === 0) return undefined;
  return keys.find((key) =>
    items.every(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        ["string", "number"].includes(
          typeof (item as Record<string, unknown>)[key],
        ),
    ),
  );
}

function pointerOf(steps: readonly WorldTextStep[]): string {
  return steps
    .map((step, index) =>
      typeof step === "string"
        ? `${index === 0 ? "" : "."}${step}`
        : "by" in step
          ? `[${step.by}=${step.value}]`
          : `[${step.index}]`,
    )
    .join("");
}

function textUnits(
  source: StructuredFile,
  baseLocale: string,
): WorldTextUnit[] {
  const units: WorldTextUnit[] = [];
  const add = (steps: readonly WorldTextStep[], text: string) => {
    const pointer = pointerOf(steps);
    units.push({
      file: source.file,
      id: `${source.file}#${pointer}`,
      steps,
      pointer,
      text,
    });
  };
  const walk = (
    value: unknown,
    steps: readonly WorldTextStep[],
    key: string,
  ): void => {
    if (typeof value === "string") {
      if (source.notText?.has(pointerOf(steps))) return;
      if (isText(key, value, baseLocale)) add(steps, value);
      return;
    }
    if (Array.isArray(value)) {
      // A list of plain texts is one unit: the locale file replaces the whole
      // list. Trigger words are text even when every word is lowercase;
      // other lists need at least one item that reads as text.
      if (
        value.every((item) => typeof item === "string") &&
        (key === "keys" ||
          key === "keywords" ||
          value.some((item) => isText(key, item as string, baseLocale)))
      ) {
        value.forEach((item, index) => {
          if (
            key === "keys" || key === "keywords"
              ? item.trim()
              : /\p{L}/u.test(item as string)
          )
            add([...steps, { index }], item as string);
        });
        return;
      }
      const by = elementKey(value, source.arrayKeys);
      value.forEach((item, index) =>
        walk(
          item,
          [
            ...steps,
            by
              ? { by, value: (item as Record<string, string | number>)[by]! }
              : { index },
          ],
          key,
        ),
      );
      return;
    }
    if (value === null || typeof value !== "object") return;
    const identity = steps.at(-1);
    for (const [name, child] of Object.entries(value)) {
      if (
        typeof identity === "object" &&
        "by" in identity &&
        name === identity.by
      )
        continue;
      walk(child, [...steps, name], name);
    }
  };
  walk(source.value, [], "");
  return units;
}

type SchemaNode = Readonly<Record<string, unknown>>;

/**
 * The texts of a dimensions file, by its schema. `blocked` collects the
 * pointers of values that read as text at nodes that are not `x-i18n`.
 */
function dimensionUnits(
  source: StructuredFile,
  baseLocale: string,
  blocked: string[],
): WorldTextUnit[] {
  const units: WorldTextUnit[] = [];
  // The schema says the place holds text. Text with nothing to translate
  // ("ID" in a Chinese world, a number) still needs no entry.
  const cjkBase = /^(zh|ja|ko)([-_]|$)/i.test(baseLocale);
  const add = (steps: readonly WorldTextStep[], text: unknown) => {
    if (typeof text !== "string") return;
    if (cjkBase ? !CJK.test(text) : !/\p{L}/u.test(text)) return;
    const pointer = pointerOf(steps);
    units.push({
      file: source.file,
      id: `${source.file}#${pointer}`,
      steps,
      pointer,
      text,
    });
  };
  const labels = (node: unknown, steps: readonly WorldTextStep[]): void => {
    if (node === null || typeof node !== "object" || Array.isArray(node))
      return;
    const schema = node as SchemaNode;
    add([...steps, "title"], schema.title);
    const enumLabels = schema["x-enumLabels"];
    if (enumLabels !== null && typeof enumLabels === "object")
      for (const [member, label] of Object.entries(enumLabels))
        add([...steps, "x-enumLabels", member], label);
    if (schema.properties !== null && typeof schema.properties === "object")
      for (const [name, child] of Object.entries(schema.properties))
        labels(child, [...steps, "properties", name]);
    labels(schema.items, [...steps, "items"]);
    if (typeof schema.additionalProperties === "object")
      labels(schema.additionalProperties, [...steps, "additionalProperties"]);
  };
  const values = (
    node: unknown,
    value: unknown,
    steps: readonly WorldTextStep[],
  ): void => {
    const schema =
      node !== null && typeof node === "object" ? (node as SchemaNode) : {};
    if (typeof value === "string") {
      if (schema["x-i18n"] === true) add(steps, value);
      else if (!schema.enum && isText("", value, baseLocale))
        blocked.push(pointerOf(steps));
      return;
    }
    if (Array.isArray(value)) {
      const by = elementKey(value, source.arrayKeys);
      value.forEach((item, index) =>
        values(schema.items, item, [
          ...steps,
          by
            ? { by, value: (item as Record<string, string | number>)[by]! }
            : { index },
        ]),
      );
      return;
    }
    if (value === null || typeof value !== "object") return;
    const properties =
      schema.properties !== null && typeof schema.properties === "object"
        ? (schema.properties as Record<string, unknown>)
        : {};
    for (const [name, child] of Object.entries(value))
      values(
        properties[name] ??
          (typeof schema.additionalProperties === "object"
            ? schema.additionalProperties
            : undefined),
        child,
        [...steps, name],
      );
  };

  if (source.value === null || typeof source.value !== "object") return units;
  for (const [id, definition] of Object.entries(source.value)) {
    if (definition === null || typeof definition !== "object") continue;
    const { name, description, updateRule, schema, initialValue } =
      definition as Record<string, unknown>;
    add([id, "name"], name);
    add([id, "description"], description);
    add([id, "updateRule"], updateRule);
    labels(schema, [id, "schema"]);
    values(schema, initialValue, [id, "initialValue"]);
  }
  return units;
}

function valueAt(root: unknown, steps: readonly WorldTextStep[]): unknown {
  let current = root;
  for (const step of steps) {
    if (current === null || typeof current !== "object") return undefined;
    if (typeof step === "string")
      current = (current as Record<string, unknown>)[step];
    else if (!Array.isArray(current)) return undefined;
    else if ("by" in step)
      current = current.find(
        (item) =>
          item !== null &&
          typeof item === "object" &&
          (item as Record<string, unknown>)[step.by] === step.value,
      );
    else current = current[step.index];
  }
  return current;
}

/**
 * Put translations into an overlay that mirrors the main value. A list of
 * plain texts is translated as a whole: the overlay's list replaces the main
 * one, so it is written only when every item has a translation.
 */
function buildOverlay(
  main: unknown,
  existing: unknown,
  translations: ReadonlyMap<string, string>,
  source: StructuredFile,
  steps: readonly WorldTextStep[],
): unknown {
  if (typeof main === "string") {
    const translated = translations.get(`${source.file}#${pointerOf(steps)}`);
    return translated ?? (typeof existing === "string" ? existing : undefined);
  }
  if (Array.isArray(main)) {
    const by = elementKey(main, source.arrayKeys);
    if (by) {
      const items = main.flatMap((item) => {
        const id = (item as Record<string, string | number>)[by]!;
        const previous = Array.isArray(existing)
          ? existing.find(
              (entry) =>
                entry !== null &&
                typeof entry === "object" &&
                (entry as Record<string, unknown>)[by] === id,
            )
          : undefined;
        const overlay = buildOverlay(item, previous, translations, source, [
          ...steps,
          { by, value: id },
        ]) as Record<string, unknown> | undefined;
        return overlay ? [{ [by]: id, ...overlay }] : [];
      });
      return items.length > 0 ? items : undefined;
    }
    if (main.every((item) => typeof item === "string")) {
      // A translated word list may have a different length. Rewriting other
      // text in this file must not resize it to the source list.
      if (
        Array.isArray(existing) &&
        !main.some((_, index) =>
          translations.has(
            `${source.file}#${pointerOf([...steps, { index }])}`,
          ),
        )
      )
        return existing;
      const items = main.map((item, index) =>
        buildOverlay(
          item,
          Array.isArray(existing) ? existing[index] : undefined,
          translations,
          source,
          [...steps, { index }],
        ),
      );
      // Untranslated identifiers in the list stay as they are.
      const complete = items.map((item, index) => item ?? main[index]);
      return items.some((item) => item !== undefined) ? complete : undefined;
    }
    // Items with no id are matched by position; `null` keeps the main item.
    const items = main.map((item, index) =>
      buildOverlay(
        item,
        Array.isArray(existing) ? existing[index] : undefined,
        translations,
        source,
        [...steps, { index }],
      ),
    );
    return items.some((item) => item !== undefined)
      ? items.map((item) => item ?? null)
      : undefined;
  }
  if (main === null || typeof main !== "object") return undefined;
  const result: Record<string, unknown> = {};
  const identity = steps.at(-1);
  for (const [name, child] of Object.entries(main)) {
    if (
      typeof identity === "object" &&
      "by" in identity &&
      name === identity.by
    )
      continue;
    const overlay = buildOverlay(
      child,
      existing !== null &&
        typeof existing === "object" &&
        !Array.isArray(existing)
        ? (existing as Record<string, unknown>)[name]
        : undefined,
      translations,
      source,
      [...steps, name],
    );
    if (overlay !== undefined) result[name] = overlay;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function localeFileName(file: string, locale: string): string {
  return path.posix.join("locales", locale, file);
}

async function readStructured(
  worldDir: string,
  file: string,
): Promise<unknown> {
  const text = await readFile(path.join(worldDir, file), "utf-8");
  return file.endsWith(".json") ? JSON.parse(text) : parseYaml(text);
}

interface WorldFiles {
  readonly baseLocale: string;
  readonly structured: readonly StructuredFile[];
  readonly prose: readonly string[];
}

/** The files of a world package that hold text, with the main value of each. */
async function worldFiles(worldDir: string): Promise<WorldFiles> {
  const manifest = (await readStructured(worldDir, "world.yaml")) as Record<
    string,
    unknown
  >;
  const baseLocale =
    typeof manifest.defaultLocale === "string"
      ? manifest.defaultLocale
      : DEFAULT_LOCALE;
  const structured: StructuredFile[] = [
    {
      file: "world.yaml",
      format: "yaml",
      arrayKeys: ["id"],
      value: manifest,
      notText: MANIFEST_NOT_TEXT,
    },
  ];
  const prose: string[] = [];
  if (await fileExists(path.join(worldDir, "WORLD.md"))) prose.push("WORLD.md");

  for (const file of await packageFiles(worldDir)) {
    if (!/^content\/.+\.(yaml|yml|json)$/.test(file)) continue;
    structured.push({
      file,
      format: file.endsWith(".json") ? "json" : "yaml",
      arrayKeys: ["id"],
      records: true,
      value: recordTable(await readStructured(worldDir, file)),
    });
  }
  return { baseLocale, structured, prose };
}

function recordTable(raw: unknown) {
  const list = Array.isArray(raw) ? raw : isRecord(raw) ? raw.records : null;
  if (!Array.isArray(list)) throw new Error("Invalid world records");
  return Object.fromEntries(
    list.map(({ contract, key, value }) => [contract + "/" + key, value]),
  );
}
function translatedSource(source: StructuredFile, raw: unknown) {
  return source.records ? recordTable(raw) : raw;
}
function recordUnits(
  source: StructuredFile,
  locale: string,
  blocked: string[],
  registry?: PluginCatalogue,
) {
  const declarations = receivers(registry);
  return Object.entries(source.value as Record<string, unknown>).flatMap(
    ([identity, value]) => {
      const [contract, key] = identity.split("/") as [string, string];
      const dimensions = contract === "world.dimensions@1";
      const subset = { ...source, value: { [key]: value } };
      const units = dimensions
        ? dimensionUnits(subset, locale, blocked)
        : textUnits(subset, locale);
      const paths =
        kernelText[contract] ??
        commonTextPaths(
          declarations.filter(
            (d) => d.contract === contract && d.visibility === "public",
          ),
        );
      return units.flatMap((unit) => {
        const steps = [identity, ...unit.steps.slice(1)];
        const path = unit.steps
          .slice(1)
          .map((s) => (typeof s === "string" ? s : "[]"))
          .join(".")
          .replaceAll(".[]", "[]");
        if (
          !dimensions &&
          !paths.some(
            (p) =>
              p === path ||
              (p.endsWith(".**") && path.startsWith(p.slice(0, -2))),
          )
        )
          return [];
        return [{ ...unit, steps, id: source.file + "#" + pointerOf(steps) }];
      });
    },
  );
}
async function overlayOf(
  worldDir: string,
  file: string,
  locale: string,
): Promise<{ file: string; path: string } | undefined> {
  const rel = localeFileName(file, locale);
  const target = path.join(worldDir, rel);
  return (await fileExists(target)) ? { path: target, file: rel } : undefined;
}

/** What `locale` translates of the world, file by file, and what it lacks. */
export async function worldTranslationStatus(
  worldDir: string,
  locale: string,
  registry?: PluginCatalogue,
): Promise<WorldTranslationStatus> {
  const { baseLocale, structured, prose } = await worldFiles(worldDir);
  const files: WorldFileTranslationStatus[] = [];
  for (const source of structured) {
    const blocked: string[] = [];
    const units = source.records
      ? recordUnits(source, baseLocale, blocked, registry)
      : textUnits(source, baseLocale).filter((u) =>
          /^(name|summary|pluginPitch\.(label|reason|description)|characterSchema\.attributes\[[^\]]+\]\.(name|description))$/.test(
            u.pointer,
          ),
        );
    if (units.length === 0 && blocked.length === 0) continue;
    const overlay = await overlayOf(worldDir, source.file, locale);
    const translated = overlay
      ? translatedSource(source, await readStructured(worldDir, overlay.file))
      : undefined;
    const terms: { source: string; target: string }[] = [];
    const missing: WorldTextUnit[] = [];
    for (const unit of units) {
      const target = valueAt(translated, unit.steps);
      const last = unit.steps.at(-1);
      // A translated list of plain texts stands for the whole main list,
      // whatever its length: its items do not line up one to one.
      const inTranslatedList =
        typeof last === "object" &&
        "index" in last &&
        Array.isArray(valueAt(translated, unit.steps.slice(0, -1)));
      if (inTranslatedList) continue;
      if (typeof target !== "string") missing.push(unit);
      else if (unit.text.length <= 40 && target !== unit.text)
        terms.push({ source: unit.text, target });
    }
    files.push({
      file: source.file,
      localeFile: overlay?.file ?? localeFileName(source.file, locale),
      total: units.length,
      missing,
      terms,
      ...(blocked.length > 0 ? { notTranslatable: blocked } : {}),
    });
  }
  for (const file of prose) {
    const overlay = await overlayOf(worldDir, file, locale);
    const text = await readFile(path.join(worldDir, file), "utf-8");
    files.push({
      file,
      localeFile: overlay?.file ?? localeFileName(file, locale),
      total: 1,
      terms: [],
      missing: overlay
        ? []
        : [{ file, id: `${file}#`, steps: [], pointer: "", text, prose: true }],
    });
  }
  return { baseLocale, locale, files };
}

/**
 * Write translations into the world's locale files. `translations` maps a
 * unit id to its translation. A structured file gets an overlay with only the
 * translated text; a prose file is written whole. Returns the files written.
 */
export async function writeWorldTranslations(
  worldDir: string,
  locale: string,
  translations: ReadonlyMap<string, string>,
): Promise<string[]> {
  const { structured, prose } = await worldFiles(worldDir);
  const written: string[] = [];
  for (const source of structured) {
    if (
      ![...translations.keys()].some((id) => id.startsWith(`${source.file}#`))
    )
      continue;
    const existing = await overlayOf(worldDir, source.file, locale);
    const overlay = buildOverlay(
      source.value,
      existing
        ? translatedSource(
            source,
            await readStructured(worldDir, existing.file),
          )
        : undefined,
      translations,
      source,
      [],
    );
    if (overlay === undefined) continue;
    const encoded = source.records
      ? Object.entries(overlay as Record<string, unknown>).map(
          ([identity, value]) => {
            const [contract, key] = identity.split("/");
            return { contract, key, value };
          },
        )
      : overlay;
    const target = existing?.file ?? localeFileName(source.file, locale);
    await mkdir(path.dirname(path.join(worldDir, target)), { recursive: true });
    await writeFile(
      path.join(worldDir, target),
      source.format === "json"
        ? `${JSON.stringify(encoded, null, 2)}\n`
        : stringifyYaml(encoded, { lineWidth: 0 }),
    );
    written.push(target);
  }
  for (const file of prose) {
    const text = translations.get(`${file}#`);
    if (text === undefined) continue;
    const target =
      (await overlayOf(worldDir, file, locale))?.file ??
      localeFileName(file, locale);
    await mkdir(path.dirname(path.join(worldDir, target)), { recursive: true });
    await writeFile(path.join(worldDir, target), `${text.trimEnd()}\n`);
    written.push(target);
  }
  return written;
}
