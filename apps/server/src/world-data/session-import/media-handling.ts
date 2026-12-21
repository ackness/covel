import type { MediaStore } from "@covel/store";
export interface WorldDataImportedMediaRef {
  temporarySessionId: string;
  id: string;
  sessionId: string;
  pluginId?: string;
}
import path from "node:path";
export function mediaMime(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".mp4":
      return "video/mp4";
    default:
      return "application/octet-stream";
  }
}

/** Release only preparation claims; never another import's or session's refs. */
export async function releaseWorldDataMediaRefs(options: {
  mediaStore?: MediaStore;
  refs: readonly WorldDataImportedMediaRef[];
}): Promise<void> {
  if (!options.mediaStore) return;
  for (const ref of options.refs) {
    try {
      await options.mediaStore.removeRef(ref.id, ref.temporarySessionId);
    } catch {
      // Retain conservatively without masking the original import outcome.
      console.warn(
        "[world-data] failed to release a temporary media reference",
      );
    }
  }
}

export async function finalizeWorldDataMediaRefs(options: {
  mediaStore?: MediaStore;
  refs: readonly WorldDataImportedMediaRef[];
}): Promise<void> {
  if (!options.mediaStore) return;
  // One transaction: a failure part-way leaves none of the files claimed.
  await options.mediaStore.claimAssets(
    options.refs.map((ref) => ({
      id: ref.id,
      sessionId: ref.sessionId,
      ...(ref.pluginId === undefined ? {} : { pluginId: ref.pluginId }),
    })),
  );
  await releaseWorldDataMediaRefs(options);
}
