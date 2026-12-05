/**
 * media.mjs — Deterministic PNG/JPEG/WebP & H.264 MP4 validator + content-addressed media store.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { sha256Hex } from "./git_tree.mjs";
import { isMp4Signature, MAX_MP4_BYTES, validateMp4Structure } from "./media_mp4.mjs";

export const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
export const VIEWPORT_RE = /^[1-9]\d{0,4}x[1-9]\d{0,4}$/;
const FORBIDDEN_ROUTE_CTRL_RE =
  /[\x00-\x1f\x7f-\x9f\r\n\u00ad\u034f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/u;

export { isMp4Signature, MAX_MP4_BYTES, validateMp4Structure };

export function writeFileAtomic(targetPath, data) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    if (!fs.existsSync(targetPath)) throw err;
  }
}

function validatePngStructure(buf) {
  if (buf.length < 33) throw new Error("Truncated PNG image.");
  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idatParts = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (crcEnd > buf.length) throw new Error(`Truncated PNG chunk "${type}".`);
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = zlib.crc32(buf.subarray(offset + 4, dataEnd)) >>> 0;
    if (actualCrc !== expectedCrc) {
      throw new Error(`Corrupted PNG: CRC mismatch in chunk "${type}".`);
    }
    if (type === "IHDR") {
      if (length !== 13) throw new Error("Invalid PNG IHDR length.");
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      if (width <= 0 || height <= 0) throw new Error("Invalid PNG zero dimensions.");
      sawIhdr = true;
    } else if (type === "IDAT") {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    offset = crcEnd;
  }
  if (!sawIhdr || !sawIend || idatParts.length === 0) {
    throw new Error("Incomplete PNG stream (missing IHDR, IDAT, or IEND).");
  }
  const maxOut = Math.min(256 * 1024 * 1024, Math.max(65536, height * (1 + width * 8) * 2));
  const inflated = zlib.inflateSync(Buffer.concat(idatParts), { maxOutputLength: maxOut });
  if (inflated.length < height) {
    throw new Error("Corrupted PNG: decompressed IDAT payload is smaller than image height.");
  }
  return { format: "png", height, width };
}

export function makeSolidPng(width, height, [r, g, b, a = 255] = [34, 139, 34, 255]) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const makeChunk = (typeStr, dataBuf) => {
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(dataBuf.length, 0);
    const typeBuf = Buffer.from(typeStr, "ascii");
    const crcVal = zlib.crc32(Buffer.concat([typeBuf, dataBuf])) >>> 0;
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crcVal, 0);
    return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rowLen = 1 + width * 4;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowLen;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const p = rowStart + 1 + x * 4;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
      raw[p + 3] = a;
    }
  }
  return Buffer.concat([
    sig,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", zlib.deflateSync(raw)),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function parseImageDimensions(buf) {
  if (buf.length > MAX_IMAGE_BYTES) {
    throw new Error("Image exceeds 64 MiB limit.");
  }
  if (
    buf.length >= 33 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return validatePngStructure(buf);
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9) {
    let i = 2;
    while (i + 2 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = buf[i + 1];
      if (marker === 0xff) {
        i++;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        i += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda || i + 9 >= buf.length) break;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2 || i + 2 + len > buf.length) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        const height = buf.readUInt16BE(i + 5);
        const width = buf.readUInt16BE(i + 7);
        if (width > 0 && height > 0) return { format: "jpeg", height, width };
      }
      i += 2 + len;
    }
  }
  if (buf.length >= 21 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      return { format: "webp", height: 1 + buf.readUIntLE(27, 3), width: 1 + buf.readUIntLE(24, 3) };
    }
    if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { format: "webp", height, width };
    }
    if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { format: "webp", height, width };
    }
  }
  throw new Error("Unsupported or corrupted image file (expected valid PNG, JPEG, or WebP).");
}

export function validateVisualMedia(buf, filePathHint = "") {
  const lowerExt = filePathHint ? path.extname(filePathHint).toLowerCase() : "";
  const sha256 = sha256Hex(buf);
  if (isMp4Signature(buf)) {
    if (lowerExt && lowerExt !== ".mp4") {
      throw new Error(`MP4 bytes do not match extension "${lowerExt}" (expected ".mp4").`);
    }
    const info = validateMp4Structure(buf);
    return { ...info, ext: "mp4", sha256 };
  }
  if (lowerExt === ".mp4") {
    throw new Error("File has .mp4 extension but bytes are not a valid MP4 (`ftyp`) container.");
  }
  const img = parseImageDimensions(buf);
  return {
    ext: img.format === "jpeg" ? "jpg" : img.format,
    format: img.format,
    height: img.height,
    kind: "image",
    sha256,
    size_bytes: buf.length,
    width: img.width,
  };
}

export function storeLocalMediaAsset(commonDir, bytes, ext, sha256) {
  const dst = path.join(commonDir, "proof-commit", "media", `${sha256}.${ext}`);
  if (!fs.existsSync(dst)) {
    writeFileAtomic(dst, bytes);
  }
  return dst;
}

export function loadLocalMediaAsset(commonDir, sha256, ext) {
  const src = path.join(commonDir, "proof-commit", "media", `${sha256}.${ext}`);
  if (!fs.existsSync(src)) {
    throw new Error(
      `Local media blob missing at ${src} (sha256:${sha256.slice(0, 12)}). Re-attach media or run publish-pr from the machine where UI media was recorded.`,
    );
  }
  const bytes = fs.readFileSync(src);
  if (sha256Hex(bytes) !== sha256) {
    throw new Error(`Local media blob corrupted at ${src}.`);
  }
  return bytes;
}

export function assertValidRouteAndViewport(route, viewport) {
  const r = String(route ?? "").trim();
  if (!r || r.length > 240 || FORBIDDEN_ROUTE_CTRL_RE.test(r)) {
    throw new Error("Invalid UI route: must be 1..240 single-line printable characters.");
  }
  if (!VIEWPORT_RE.test(String(viewport ?? ""))) {
    throw new Error(`Invalid UI viewport "${viewport}" (expected WxH, e.g. 390x844).`);
  }
  return { route: r, viewport: String(viewport) };
}

export function formatUiMediaTrailer({ after, before = null, route = "/", viewport }) {
  const clean = assertValidRouteAndViewport(route, viewport);
  const fmtSlot = (m) => (m ? `${m.kind}/${m.format}@sha256:${m.sha256}` : "none");
  return `UI-Media: route=${encodeURIComponent(clean.route)} viewport=${clean.viewport} before=${fmtSlot(before)} after=${fmtSlot(after)}`;
}

export function parseUiMediaTrailer(rawValue) {
  const m =
    /^route=(\S+)\s+viewport=([1-9]\d{0,4}x[1-9]\d{0,4})\s+before=(none|(?:image\/(?:png|jpeg|webp)|video\/mp4)@sha256:[0-9a-f]{64})\s+after=((?:image\/(?:png|jpeg|webp)|video\/mp4)@sha256:[0-9a-f]{64})$/.exec(
      String(rawValue ?? "").trim(),
    );
  if (!m) {
    throw new Error(`Invalid UI-Media trailer: "${rawValue}".`);
  }
  let decodedRoute;
  try {
    decodedRoute = decodeURIComponent(m[1]);
  } catch {
    throw new Error("Invalid percent-encoding in UI-Media route.");
  }
  const clean = assertValidRouteAndViewport(decodedRoute, m[2]);

  const parseSlot = (tok) => {
    if (tok === "none") return null;
    const [kf, shaPart] = tok.split("@sha256:");
    const [kind, format] = kf.split("/");
    return {
      ext: format === "jpeg" ? "jpg" : format,
      format,
      kind,
      sha256: shaPart,
    };
  };
  const before = parseSlot(m[3]);
  const after = parseSlot(m[4]);
  if (before && before.kind !== after.kind) {
    throw new Error("UI-Media mixed image and video slots are disallowed.");
  }
  return {
    after,
    before,
    route: clean.route,
    viewport: clean.viewport,
  };
}
