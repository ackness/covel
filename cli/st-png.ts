const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SAFE_IMAGE_CHUNKS = new Set([
  "IHDR",
  "PLTE",
  "IDAT",
  "IEND",
  "tRNS",
  "gAMA",
  "cHRM",
  "sRGB",
  "iCCP",
  "pHYs",
  "bKGD",
]);

export const MAX_TEXT_CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_COVER_PNG_BYTES = 8 * 1024 * 1024;

export function isPngBuffer(buf: Buffer): boolean {
  return buf.length >= PNG_SIGNATURE.length && buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

export type ExtractedPngCard = {
  cardJson: unknown;
  sanitizedPng: Buffer;
  unsupported: string[];
};

/** Reads SillyTavern ccv3/chara tEXt JSON from a PNG and strips metadata chunks from the cover image. */
export function extractPngCard(buf: Buffer): ExtractedPngCard {
  if (!isPngBuffer(buf)) throw new Error("Expected a valid PNG image");

  const keptChunks: Buffer[] = [PNG_SIGNATURE];
  let keptBytes = PNG_SIGNATURE.length;
  let hasIhdr = false;
  let hasIdat = false;
  let hasIend = false;
  let ccv3Raw: string | undefined;
  let charaRaw: string | undefined;
  const unsupported: string[] = [];

  let offset = PNG_SIGNATURE.length;
  while (offset < buf.length) {
    if (offset + 12 > buf.length) throw new Error("Truncated PNG chunk header");
    const length = buf.readUInt32BE(offset);
    if (length > 0x7fffffff || offset + 12 + length > buf.length) throw new Error("Invalid PNG chunk length");
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + length);
    const fullChunk = buf.subarray(offset, offset + 12 + length);
    offset += 12 + length;

    if (type === "IHDR") hasIhdr = true;
    if (type === "IDAT") hasIdat = true;
    if (SAFE_IMAGE_CHUNKS.has(type)) {
      keptBytes += fullChunk.length;
      if (keptBytes > MAX_COVER_PNG_BYTES) throw new Error("PNG image exceeds cover size limit");
      keptChunks.push(fullChunk);
    }

    if (type === "tEXt") {
      const nul = data.indexOf(0);
      if (nul > 0) {
        const keyword = data.subarray(0, nul).toString("latin1").toLowerCase();
        if (keyword === "ccv3" || keyword === "chara") {
          if (length > MAX_TEXT_CHUNK_BYTES) throw new Error(`PNG ${keyword} chunk exceeds size limit`);
          const encoded = data.subarray(nul + 1).toString("latin1").trim();
          if (keyword === "ccv3") ccv3Raw = encoded;
          else charaRaw = encoded;
        }
      }
    } else if (type === "zTXt" || type === "iTXt") {
      const nul = data.indexOf(0);
      if (nul > 0) {
        const keyword = data.subarray(0, nul).toString("latin1").toLowerCase();
        if (keyword === "ccv3" || keyword === "chara") {
          unsupported.push(`compressed PNG ${type} chunk "${keyword}" (not decompressed)`);
        }
      }
    }

    if (type === "IEND") {
      hasIend = true;
      break;
    }
  }

  if (!hasIhdr || !hasIdat || !hasIend) throw new Error("Incomplete PNG image data");
  const rawPayload = ccv3Raw ?? charaRaw;
  if (!rawPayload) throw new Error("PNG has no SillyTavern ccv3 or chara tEXt chunk");

  let decoded: string;
  try {
    decoded = Buffer.from(rawPayload, "base64").toString("utf8");
  } catch {
    throw new Error("Invalid base64 in PNG character chunk");
  }
  let cardJson: unknown;
  try {
    cardJson = JSON.parse(decoded);
  } catch {
    throw new Error("Invalid JSON in PNG character chunk");
  }
  if (ccv3Raw && charaRaw) unsupported.push("duplicate v2 chara PNG chunk (preferred ccv3)");

  return { cardJson, sanitizedPng: Buffer.concat(keptChunks), unsupported };
}
