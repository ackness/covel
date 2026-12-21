import path from "node:path";
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { MEDIA_PIN_REF_PREFIX, i18nTextSchema } from "@covel/shared";
import {
  worldAssetEntrySchema,
  type WorldAssetEntry,
  type WorldReceiverAssets,
} from "@covel/shared/world-content";
import type { MediaStore } from "@covel/store";
import { z } from "zod";
import {
  mediaMime,
  type WorldDataImportedMediaRef,
} from "./session-import/media-handling.js";
import { resolveWorldRoot } from "./session-import/utils.js";
import { referringValues } from "./record-checks.js";
import { resolveContainedPath } from "./safe-path.js";
import { WorldDataImportError } from "./types.js";
import { sha256Hex } from "./digest.js";
import { readStructuredFile } from "./structured-file.js";

const textFields = {
  title: i18nTextSchema.optional(),
  caption: i18nTextSchema.optional(),
  description: i18nTextSchema.optional(),
  background: i18nTextSchema.optional(),
  location: i18nTextSchema.optional(),
  storyContext: i18nTextSchema.optional(),
  visualNotes: i18nTextSchema.optional(),
  depiction: i18nTextSchema.optional(),
};
const translation = z.strictObject({
  id: z.string().optional(),
  path: z.string().optional(),
  ...textFields,
});
const metadata = translation.extend({
  path: z.string(),
  mime: z.string().optional(),
  size: z.number().optional(),
  sha256: z.string().optional(),
  category: worldAssetEntrySchema.shape.category,
  tags: z.array(z.string()).optional(),
  kind: z
    .enum(["image", "audio", "hero", "map", "scene", "still", "portrait"])
    .optional(),
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
  relatedCharacters: z.array(z.string()).optional(),
  spoilerLevel: z.string().optional(),
});
export type AssetMetadata = z.infer<typeof metadata>;
export function sha256(data: Uint8Array | string) {
  return sha256Hex(data).slice("sha256:".length);
}
export function assetById(assets: readonly WorldAssetEntry[], id: unknown) {
  return assets.find((entry) => entry.id === id || entry.path === id);
}
export function galleryAsset(entry: WorldAssetEntry) {
  return (
    entry.kind === "image" &&
    (entry.category === "gallery" || entry.path.startsWith("assets/gallery/"))
  );
}
function assetPath(file: string) {
  return file.startsWith("assets/") ? file : "assets/" + file;
}
async function entries(root: string, files: string[], prefix: string) {
  const manifests = files.filter(
    (f) =>
      f.startsWith(prefix) &&
      /^manifest\.(yaml|yml|json)$/.test(f.slice(prefix.length)),
  );
  if (manifests.length > 1) throw new Error("Duplicate asset manifest");
  const file = manifests[0];
  if (!file) return [];
  const raw = await readStructuredFile(
    path.join(root, file),
    file.endsWith(".json") ? "json" : "yaml",
  );
  return Array.isArray(raw)
    ? raw
    : z.strictObject({ assets: z.array(z.unknown()) }).parse(raw).assets;
}
export async function indexAssets(
  root: string,
  files: string[],
  baseLocale: string,
  locales: string[],
) {
  const declared = new Map<string, AssetMetadata>();
  for (const raw of await entries(root, files, "assets/")) {
    const item = metadata.parse(raw),
      file = assetPath(item.path);
    if (declared.has(file) || !files.includes(file))
      throw new Error("Duplicate or missing asset " + file);
    declared.set(file, item);
  }
  const assets: WorldAssetEntry[] = [];
  const editorial = new Map<string, AssetMetadata>();
  let bytes = 0;
  for (const file of files.filter(
    (f) =>
      f.startsWith("assets/") && !/^assets\/manifest\.(yaml|yml|json)$/.test(f),
  )) {
    const info = declared.get(file) ?? { path: file };
    const mime = mediaMime(file),
      kind = mime.split("/")[0];
    const id = info.id ?? file.slice(7);
    if (assets.some((a) => a.id === id))
      throw new Error("Duplicate asset id " + id);
    const absolute = path.join(root, file),
      size = (await stat(absolute)).size;
    bytes += size;
    if (size < 1 || size > 20 * 1024 * 1024 || bytes > 100 * 1024 * 1024)
      throw new Error("Asset size limit exceeded");
    if (info.kind && (info.kind === "audio" ? "audio" : "image") !== kind)
      throw new Error("Asset kind mismatch");
    const hash = sha256(await readFile(absolute));
    if (
      (info.mime && info.mime !== mime) ||
      (info.size !== undefined && info.size !== size) ||
      (info.sha256 && info.sha256 !== hash)
    )
      throw new Error("Incorrect asset metadata " + file);
    assets.push(
      worldAssetEntrySchema.parse({
        id,
        path: file,
        kind,
        mime,
        size,
        sha256: hash,
        title: info.title,
        caption: info.caption ?? info.description,
        category: info.category,
        tags: info.tags,
      }),
    );
    editorial.set(id, info);
  }
  for (const locale of locales) {
    const seen = new Set<string>();
    for (const raw of await entries(
      root,
      files,
      "locales/" + locale + "/assets/",
    )) {
      const patch = translation.parse(raw);
      const asset = assetById(
        assets,
        patch.id ?? (patch.path && assetPath(patch.path)),
      );
      if (
        !asset ||
        seen.has(asset.id) ||
        (patch.path && assetPath(patch.path) !== asset.path)
      )
        throw new Error("Invalid translated asset");
      seen.add(asset.id);
      const info = editorial.get(asset.id)!;
      for (const key of Object.keys(
        textFields,
      ) as (keyof typeof textFields)[]) {
        const value = patch[key];
        if (value === undefined) continue;
        const base = info[key];
        if (typeof value !== "string" || !base)
          throw new Error("Invalid asset text overlay");
        info[key] = {
          ...(typeof base === "string" ? { [baseLocale]: base } : base),
          [locale]: value,
        };
      }
      asset.title = info.title;
      asset.caption = info.caption ?? info.description;
    }
  }
  return { assets, editorial };
}

export type AssetClaims = Map<
  string,
  { entry: WorldAssetEntry; pluginId?: string }
>;
export function resolveAssets(
  value: unknown,
  policy: WorldReceiverAssets,
  assets: WorldAssetEntry[],
  pluginId: string,
  claims?: AssetClaims,
) {
  for (const path of policy.refPaths) {
    for (const { holder, value: id } of referringValues(value, path, "")) {
      const entry = assetById(assets, id);
      if (
        !entry ||
        !policy.kinds.includes(entry.kind) ||
        (policy.maxBytes !== undefined && entry.size > policy.maxBytes)
      )
        throw new WorldDataImportError(
          "Missing or incompatible asset at " + path,
        );
      claims?.set(entry.id, { entry, pluginId });
      Object.assign(holder, {
        id: entry.sha256,
        mime: entry.mime,
        size: entry.size,
        assetId: entry.id,
      });
    }
  }
}
export async function prepareAssets(
  mediaStore: MediaStore | undefined,
  worldId: string,
  dirs: readonly string[],
  sessionId: string,
  claims: AssetClaims,
) {
  const refs: WorldDataImportedMediaRef[] = [];
  if (!claims.size) return refs;
  if (!mediaStore) throw new WorldDataImportError("Media store unavailable");
  const temporarySessionId = MEDIA_PIN_REF_PREFIX + randomUUID();
  try {
    let root: string | null | undefined;
    for (const { entry, pluginId } of claims.values()) {
      if (await mediaStore.lookup(entry.sha256)) {
        await mediaStore.addRef(entry.sha256, temporarySessionId);
      } else {
        root ??= await resolveWorldRoot(worldId, dirs);
        const file =
          root &&
          (await resolveContainedPath(root, entry.path, {
            rejectSymlinks: true,
          }));
        if (!file || (await stat(file)).size !== entry.size)
          throw new WorldDataImportError("Asset unavailable");
        const bytes = await readFile(file);
        if (sha256(bytes) !== entry.sha256)
          throw new WorldDataImportError("Asset digest mismatch");
        await mediaStore.put(
          bytes,
          entry.mime,
          { filename: path.basename(file) },
          { sessionId: temporarySessionId, pluginId },
        );
      }
      refs.push({ temporarySessionId, sessionId, id: entry.sha256, pluginId });
    }
    return refs;
  } catch (error) {
    await mediaStore.releaseSession(temporarySessionId);
    throw error;
  }
}
