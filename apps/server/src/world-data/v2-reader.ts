import path from "node:path";
import { lstat, readdir, readFile } from "node:fs/promises";
import {
  applyLocaleOverlay,
  canonicalizeLocale,
  compareText,
  worldManifestSchema,
} from "@covel/shared";
import {
  worldContentRecordSchema,
  worldRevisionPayloadSchema,
  worldPublicLocaleOverlaySchema,
  type WorldRevisionPayload,
  type WorldContentVisibility,
} from "@covel/shared/world-content";
import { z } from "zod";
import { indexAssets, sha256 } from "./v2-assets.js";
import { readStructuredFile } from "./structured-file.js";

export async function packageFiles(root: string) {
  const files: string[] = [];
  if (!(await lstat(root)).isDirectory()) throw new Error("Invalid world root");
  async function walk(dir: string, depth: number) {
    if (depth > 12) throw new Error("World package exceeds scan depth");
    for (const entry of await readdir(path.join(root, dir), {
      withFileTypes: true,
    })) {
      const rel = path.posix.join(dir, entry.name);
      if (entry.isSymbolicLink())
        throw new Error("World package contains symlink: " + rel);
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) {
        await walk(rel, depth + 1);
        continue;
      }
      if (!entry.isFile() || files.length >= 4096)
        throw new Error("Invalid or oversized package");
      if (
        (await lstat(path.join(root, rel))).size >
        (rel.startsWith("assets/") ? 20 : 4) * 1024 * 1024
      )
        throw new Error("World file too large: " + rel);
      files.push(rel);
    }
  }
  await walk("", 0);
  return files.sort(compareText);
}
export function packageLocales(files: string[]) {
  return [
    ...new Set(
      files
        .filter((f) => f.startsWith("locales/"))
        .map((f) => f.split("/")[1]!),
    ),
  ].map((locale) => {
    if (!locale || canonicalizeLocale(locale) !== locale)
      throw new Error("Invalid locale " + locale);
    return locale;
  });
}

const inputRecord = z
  .strictObject({
    ...worldContentRecordSchema.shape,
    visibility: worldContentRecordSchema.shape.visibility.optional(),
  })
  .omit({ sourcePath: true });
const overlayRecord = inputRecord.omit({ order: true, visibility: true });
export async function readWorldPackage(root: string, tolerateAccent = false) {
  const files = await packageFiles(root);
  const read = (file: string) =>
    readStructuredFile(
      path.join(root, file),
      file.endsWith(".json") ? "json" : "yaml",
    );
  const prose = async (file: string) =>
    files.includes(file) ? readFile(path.join(root, file), "utf8") : undefined;
  if (!files.includes("world.yaml")) throw new Error("Missing world.yaml");
  const rawManifest = await read("world.yaml");
  if (
    tolerateAccent &&
    rawManifest &&
    typeof rawManifest === "object" &&
    "accentColor" in rawManifest &&
    !worldManifestSchema.shape.accentColor.safeParse(rawManifest.accentColor)
      .success
  ) {
    console.warn(
      String("id" in rawManifest ? rawManifest.id : root) +
        " accentColor ignored: invalid colour",
    );
    delete rawManifest.accentColor;
  }
  const manifest = worldManifestSchema.parse(rawManifest);
  manifest.id ??= path.basename(root);
  const locales = packageLocales(files);
  if (locales.includes(manifest.defaultLocale))
    throw new Error("Default locale cannot be an overlay");
  const lore = await prose("WORLD.md");
  if (lore === undefined) throw new Error("WORLD.md is missing");
  const { assets, editorial } = await indexAssets(
    root,
    files,
    manifest.defaultLocale,
    locales,
  );
  const locations = new Map<string, string>();
  const payload: WorldRevisionPayload = {
    publicContent: { lore, assets, records: [], localeOverlays: {} },
    hiddenContent: { records: [], localeOverlays: {} },
    narratorContent: { lore: await prose("narrator.md"), localeOverlays: {} },
  };
  // Gallery fields outside WorldAssetEntry are still revisioned, including
  // translations. Asset IDs may contain slashes, which record keys forbid.
  for (const entry of assets) {
    const info = editorial.get(entry.id)!;
    const {
      path: _path,
      id: _id,
      mime: _mime,
      sha256: _sha,
      size: _size,
      category: _category,
      tags: _tags,
      title: _title,
      caption: _caption,
      kind,
      ...details
    } = info;
    if (kind && kind !== "image" && kind !== "audio")
      Object.assign(details, { kind });
    if (Object.keys(details).length)
      payload.publicContent.records.push({
        contract: "world.assets@1",
        key: "asset-" + sha256(entry.id),
        visibility: "public",
        value: { path: entry.path, ...details },
      });
  }
  for (const locale of locales) {
    const prefix = "locales/" + locale + "/";
    const raw = files.includes(prefix + "world.yaml")
      ? z
          .strictObject({
            ...worldPublicLocaleOverlaySchema.shape.manifest.unwrap().shape,
            characterSchema: z.unknown().optional(),
          })
          .parse(await read(prefix + "world.yaml"))
      : {};
    const { characterSchema, ...text } = raw;
    if (characterSchema !== undefined) {
      const merged = applyLocaleOverlay(
        manifest.characterSchema,
        characterSchema,
        {
          mode: "compile",
          locale,
          baseLocale: manifest.defaultLocale,
          allowedPaths: ["attributes[].name", "attributes[].description"],
        },
      );
      if (merged.issues.length)
        throw new Error(
          "Invalid character schema overlay: " + JSON.stringify(merged.issues),
        );
      manifest.characterSchema =
        worldManifestSchema.shape.characterSchema.parse(merged.value);
    }
    const narrator = await prose(prefix + "narrator.md");
    if (narrator !== undefined)
      payload.narratorContent.localeOverlays[locale] = narrator;
    payload.publicContent.localeOverlays[locale] = {
      locale,
      manifest: text,
      lore: await prose(prefix + "WORLD.md"),
      records: {},
    };
    payload.hiddenContent.localeOverlays[locale] = { locale, records: {} };
  }
  for (const file of files) {
    const match =
      /^(?:locales\/([^/]+)\/)?(content|hidden)\/.+\.(yaml|yml|json)$/.exec(
        file,
      );
    if (!match) continue;
    const locale = match[1],
      visibility: WorldContentVisibility =
        match[2] === "hidden" ? "hidden" : "public";
    const raw = await read(file);
    const list = Array.isArray(raw)
      ? raw
      : z.strictObject({ records: z.array(z.unknown()) }).parse(raw).records;
    const target =
      visibility === "public" ? payload.publicContent : payload.hiddenContent;
    for (const item of list) {
      if (locale) {
        const { contract, key, value } = overlayRecord.parse(item);
        const table = target.localeOverlays[locale]!.records!;
        const group = (table[contract] ??= {});
        if (Object.hasOwn(group, key))
          throw new Error("Duplicate locale overlay: " + file);
        group[key] = value;
      } else {
        const record = inputRecord.parse(item);
        locations.set(record.contract + "/" + record.key, file);
        if (record.visibility && record.visibility !== visibility)
          throw new Error("Visibility mismatch: " + file);
        if (visibility === "public")
          payload.publicContent.records.push({ ...record, visibility });
        else payload.hiddenContent.records.push({ ...record, visibility });
      }
    }
  }
  for (const group of [payload.publicContent, payload.hiddenContent])
    group.records.sort(
      (a, b) =>
        (a.order ?? 0) - (b.order ?? 0) ||
        compareText(a.contract, b.contract) ||
        compareText(a.key, b.key),
    );
  return {
    manifest: worldManifestSchema.parse(manifest),
    ...worldRevisionPayloadSchema.parse(payload),
    editorial,
    locations,
  };
}
