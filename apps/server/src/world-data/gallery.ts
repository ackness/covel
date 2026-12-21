import path from "node:path";
import type { I18nText } from "@covel/shared";
import { readImageSize, type ImageSize } from "./image-size.js";
import { readWorldPackage } from "./v2-reader.js";
import { galleryAsset, assetById } from "./v2-assets.js";
import type { WorldAssetEntry } from "@covel/shared/world-content";
const WORLD_GALLERY_KINDS = [
  "hero",
  "map",
  "scene",
  "still",
  "portrait",
] as const;
export type WorldGalleryKind = (typeof WORLD_GALLERY_KINDS)[number];
export interface WorldGalleryFile {
  /** Stable identity of the picture in this world. */
  readonly id: string;
  /** Directory relative to assets/ used in the public gallery URL. */
  readonly source: string;
  readonly file: string;
  readonly absolutePath: string;
  readonly mime: string;
  readonly bytes: number;
  /** Changes when the file does; part of the URL, so a cached copy stays valid. */
  readonly version: string;
  /** What the package says the picture is; absent without a gallery file. */
  readonly kind?: WorldGalleryKind;
  readonly name?: I18nText;
  readonly description?: I18nText;
  readonly background?: I18nText;
  readonly location?: I18nText;
}

export interface WorldGalleryImage extends WorldGalleryFile, ImageSize {}

interface GalleryOptions {
  readonly worldRoot: string;
  readonly worldId: string;
  readonly covelHome?: string;
}

export type WorldDeclaredFile = Pick<
  WorldGalleryFile,
  "source" | "file" | "absolutePath" | "mime" | "bytes" | "version"
>;
export type WorldThemeMusic = WorldDeclaredFile;

function describe(root: string, entry: WorldAssetEntry) {
  return {
    id: entry.id,
    source: path.posix.dirname(entry.path).slice(7) || "assets",
    file: path.basename(entry.path),
    absolutePath: path.join(root, entry.path),
    mime: entry.mime,
    bytes: entry.size,
    version: entry.sha256,
  };
}
export async function listWorldGalleryFiles({
  worldRoot,
}: GalleryOptions): Promise<WorldGalleryFile[]> {
  const { editorial, publicContent } = await readWorldPackage(worldRoot);
  return publicContent.assets
    .filter(galleryAsset)
    .slice(0, 60)
    .map((entry) => {
      const info = editorial.get(entry.id);
      const kind = WORLD_GALLERY_KINDS.find((k) => k === info?.kind);
      return {
        ...describe(worldRoot, entry),
        kind,
        name: entry.title,
        description: entry.caption,
        location: info?.location,
        background: info?.background,
      };
    });
}
async function resolveDeclaredFile(
  worldRoot: string,
  field: "cover" | "themeMusic",
) {
  const { manifest, publicContent } = await readWorldPackage(worldRoot);
  const entry = assetById(publicContent.assets, manifest[field]);
  return entry && entry.kind === (field === "cover" ? "image" : "audio")
    ? describe(worldRoot, entry)
    : null;
}
export function resolveWorldThemeMusic({ worldRoot }: { worldRoot: string }) {
  return resolveDeclaredFile(worldRoot, "themeMusic");
}
export function resolveWorldCover({ worldRoot }: { worldRoot: string }) {
  return resolveDeclaredFile(worldRoot, "cover");
}
// Keyed by path and version, so an edited file is measured again.
const sizeCache = new Map<string, ImageSize | null>();
const SIZE_CACHE_LIMIT = 2000;

/** The gallery with pixel sizes; a file whose header cannot be read is left out. */
export async function listWorldGallery(
  options: GalleryOptions,
): Promise<WorldGalleryImage[]> {
  const images: WorldGalleryImage[] = [];
  for (const file of await listWorldGalleryFiles(options)) {
    const key = `${file.absolutePath}\u0000${file.version}`;
    let size = sizeCache.get(key);
    if (size === undefined) {
      size = await readImageSize(file.absolutePath).catch(() => null);
      if (sizeCache.size >= SIZE_CACHE_LIMIT) sizeCache.clear();
      sizeCache.set(key, size);
    }
    if (size) images.push({ ...file, ...size });
  }
  return images;
}
