import { inflateSync } from "node:zlib";

// PNG chunk checksums, including on Node 20 where zlib has no crc32 export.
const table = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});

function checksum(bytes: Buffer) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = table[(crc ^ byte) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// Fixed-size ancillary chunks written by FFmpeg for color-tagged and HDR inputs.
const metadataSizes = new Map<string, number>([
  ["pHYs", 9], ["cICP", 4], ["cHRM", 32], ["gAMA", 4], ["sRGB", 1], ["mDCv", 24], ["cLLi", 8],
]);

/** Accept the bounded, non-interlaced 8-bit truecolor profile emitted by local discovery. */
export function validVisualPng(bytes: Buffer): boolean {
  if (bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") return false;
  const parts: Buffer[] = [];
  let stride = 0;
  let height = 0;
  const metadata = new Set<string>();
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(pos);
    const end = pos + 8 + length;
    if (end + 4 > bytes.length || checksum(bytes.subarray(pos + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const kind = bytes.toString("latin1", pos + 4, pos + 8);
    const data = bytes.subarray(pos + 8, end);
    if (pos === 8) {
      if (kind !== "IHDR" || length !== 13 || data[8] !== 8 || (data[9] !== 2 && data[9] !== 6)
        || data[10] || data[11] || data[12]) return false;
      const width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (!width || !height || width > 240 || height > 160) return false;
      stride = 1 + width * (data[9] === 2 ? 3 : 4);
    } else if (!parts.length && metadataSizes.get(kind) === length && !metadata.has(kind)) {
      if ((kind === "pHYs" && data[8]! > 1) || (kind === "sRGB" && data[0]! > 3)
        || (kind === "gAMA" && !data.readUInt32BE(0)) || (kind === "cICP" && data[3]! > 1)) return false;
      metadata.add(kind);
    } else if (kind === "IDAT") {
      parts.push(data);
    } else if (kind === "IEND" && !length && end + 4 === bytes.length && parts.length) {
      const compressed = Buffer.concat(parts);
      try {
        const size = stride * height;
        const decoded = inflateSync(compressed, { maxOutputLength: size, info: true }) as unknown as
          { buffer: Buffer; engine: { bytesWritten: number } };
        if (decoded.buffer.length !== size || decoded.engine.bytesWritten !== compressed.length) return false;
        // Every byte value is legal for truecolor samples. All five PNG filters are reversible.
        for (let i = 0; i < size; i += stride) if (decoded.buffer[i]! > 4) return false;
        return true;
      } catch { return false; }
    } else return false;
    pos = end + 4;
  }
  return false;
}
