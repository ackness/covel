import { crc32, inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const STRICT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const VALID_BIT_DEPTHS: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};
const CHANNELS_BY_COLOR_TYPE: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const MAX_INFLATED_IMAGE_BYTES = 64 * 1024 * 1024;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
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

function validateIhdr(data: Buffer) {
  if (data.length !== 13) throw new Error("Invalid PNG IHDR chunk length");
  const width = data.readUInt32BE(0);
  const height = data.readUInt32BE(4);
  const bitDepth = data[8]!;
  const colorType = data[9]!;
  const compression = data[10]!;
  const filter = data[11]!;
  const interlace = data[12]!;
  const depths = VALID_BIT_DEPTHS[colorType];
  if (
    width === 0 ||
    width > 0x7fffffff ||
    height === 0 ||
    height > 0x7fffffff ||
    !depths ||
    !depths.includes(bitDepth) ||
    compression !== 0 ||
    filter !== 0 ||
    (interlace !== 0 && interlace !== 1)
  ) {
    throw new Error("Invalid PNG IHDR header");
  }
  return { width, height, bitDepth, colorType, interlace };
}

function decodeStrictBase64(raw: string): Buffer {
  if (raw.length === 0 || !STRICT_BASE64.test(raw)) throw new Error("Invalid base64 in PNG character chunk");
  const bytes = Buffer.from(raw, "base64");
  if (bytes.toString("base64") !== raw) throw new Error("Invalid base64 in PNG character chunk");
  return bytes;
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
  const idatChunks: Buffer[] = [];
  let keptBytes = PNG_SIGNATURE.length;
  let chunkIndex = 0;
  let ihdr: ReturnType<typeof validateIhdr> | undefined;
  let seenIdat = false;
  let idatBytes = 0;
  let idatClosed = false;
  let hasIend = false;
  let ccv3Raw: string | undefined;
  let charaRaw: string | undefined;
  const unsupported: string[] = [];

  let offset = PNG_SIGNATURE.length;
  while (offset < buf.length) {
    if (offset + 12 > buf.length) throw new Error("Truncated PNG chunk header");
    const length = buf.readUInt32BE(offset);
    if (length > 0x7fffffff || offset + 12 + length > buf.length) throw new Error("Invalid PNG chunk length");
    const typeBytes = buf.subarray(offset + 4, offset + 8);
    // Validate exact raw ASCII letters without lossy 7-bit decoding.
    for (let i = 0; i < 4; i++) {
      const b = typeBytes[i]!;
      if (!((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a))) throw new Error("Invalid PNG chunk type");
    }
    const type = typeBytes.toString("latin1");
    const typeAndData = buf.subarray(offset + 4, offset + 8 + length);
    const storedCrc = buf.readUInt32BE(offset + 8 + length);
    if (crc32(typeAndData) !== storedCrc) throw new Error(`Invalid PNG CRC in ${type} chunk`);

    const data = buf.subarray(offset + 8, offset + 8 + length);
    const fullChunk = buf.subarray(offset, offset + 12 + length);
    offset += 12 + length;

    if (chunkIndex === 0) {
      if (type !== "IHDR") throw new Error("PNG must start with IHDR chunk");
      ihdr = validateIhdr(data);
    } else if (type === "IHDR") {
      throw new Error("Duplicate PNG IHDR chunk");
    }
    chunkIndex++;

    if (type === "IDAT") {
      if (idatClosed) throw new Error("Non-consecutive PNG IDAT chunks");
      seenIdat = true;
      idatBytes += length;
      if (idatBytes > MAX_COVER_PNG_BYTES) throw new Error("PNG image exceeds cover size limit");
      idatChunks.push(data);
    } else if (seenIdat) {
      idatClosed = true;
    }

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
          const encoded = data.subarray(nul + 1).toString("latin1");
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
      if (length !== 0) throw new Error("Invalid PNG IEND chunk length");
      if (offset !== buf.length) throw new Error("Trailing bytes after PNG IEND chunk");
      hasIend = true;
      break;
    }
  }

  if (!ihdr || idatBytes === 0 || !hasIend) throw new Error("Incomplete PNG image data");
  const bppBits = CHANNELS_BY_COLOR_TYPE[ihdr.colorType]! * ihdr.bitDepth;
  const passBytes = (w: number, h: number) => (w > 0 && h > 0 ? h * (1 + Math.ceil((w * bppBits) / 8)) : 0);
  const expected = ihdr.interlace === 0
    ? passBytes(ihdr.width, ihdr.height)
    : ([[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] as const).reduce(
        (sum, [x, y, sx, sy]) => sum + passBytes(Math.max(0, Math.ceil((ihdr!.width - x) / sx)), Math.max(0, Math.ceil((ihdr!.height - y) / sy))),
        0,
      );
  if (expected > MAX_INFLATED_IMAGE_BYTES) throw new Error("PNG image exceeds decompressed size limit");
  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: MAX_INFLATED_IMAGE_BYTES });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE") throw new Error("PNG image exceeds decompressed size limit");
    throw new Error("Invalid PNG image data stream");
  }
  if (inflated.length !== expected) throw new Error("Invalid PNG image data stream");
  const rawPayload = ccv3Raw ?? charaRaw;
  if (!rawPayload) throw new Error("PNG has no SillyTavern ccv3 or chara tEXt chunk");

  const payloadBytes = decodeStrictBase64(rawPayload);
  let decoded: string;
  try {
    decoded = UTF8_FATAL.decode(payloadBytes);
  } catch {
    throw new Error("Invalid UTF-8 in PNG character chunk");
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
