/**
 * media_mp4.mjs — Bounded zero-dependency ISO-BMFF (MP4) structural validator (Decision D1, M01–M02).
 * Enforces the narrow GitHub-compatible profile:
 *   - MP4 container (ftyp + moov + non-empty mdat), non-fragmented (rejects moof / mvex)
 *   - Maximum 10,000,000 decimal bytes
 *   - Exactly 1 declared video track (hdlr === "vide")
 *   - Video sample description stsd -> avc1 with structurally present avcC (H.264)
 *   - Bounded box count (4096) and nesting depth (16), 64-bit extended sizes, no zero-progress loops.
 *
 * NOTE: Establishes container-profile validity only — does not decode video frames or verify playback.
 */

export const MAX_MP4_BYTES = 10_000_000; // Conservative decimal 10 MB (GitHub free-plan limit)
export const MAX_MP4_BOXES = 4096;
export const MAX_MP4_DEPTH = 16;

const UNSUPPORTED_VIDEO_CODECS = new Set([
  "hvc1",
  "hev1",
  "av01",
  "vp09",
  "vp08",
  "mp4v",
  "avc3",
]);

export function isMp4Signature(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 12 &&
    buf.toString("ascii", 4, 8) === "ftyp"
  );
}

function readBoxHeader(buf, offset, containerEnd) {
  if (offset + 8 > containerEnd) {
    throw new Error(`Truncated MP4 box header at byte ${offset}.`);
  }
  const size32 = buf.readUInt32BE(offset);
  const type = buf.toString("ascii", offset + 4, offset + 8);
  if (!/^[\x20-\x7e]{4}$/.test(type)) {
    throw new Error(`Invalid MP4 box fourcc at byte ${offset}.`);
  }

  let headerSize = 8;
  let boxSize;
  if (size32 === 1) {
    if (offset + 16 > containerEnd) {
      throw new Error(`Truncated MP4 64-bit extended size in box "${type}" at byte ${offset}.`);
    }
    const size64 = buf.readBigUInt64BE(offset + 8);
    if (size64 < 16n) {
      throw new Error(`Invalid MP4 64-bit box size (${size64}) in "${type}" at byte ${offset}.`);
    }
    const remaining = BigInt(containerEnd - offset);
    if (size64 > remaining) {
      throw new Error(`MP4 box "${type}" 64-bit size (${size64}) exceeds container bounds.`);
    }
    boxSize = Number(size64);
    headerSize = 16;
  } else if (size32 === 0) {
    boxSize = containerEnd - offset;
  } else {
    if (size32 < 8) {
      throw new Error(`Invalid MP4 box size (${size32} < 8) in "${type}" at byte ${offset}.`);
    }
    if (offset + size32 > containerEnd) {
      throw new Error(`MP4 box "${type}" size (${size32}) exceeds container bounds.`);
    }
    boxSize = size32;
  }

  if (boxSize < headerSize || offset + boxSize <= offset) {
    throw new Error(`MP4 zero-progress or malformed box "${type}" at byte ${offset}.`);
  }
  return {
    bodyEnd: offset + boxSize,
    bodyStart: offset + headerSize,
    end: offset + boxSize,
    headerSize,
    size: boxSize,
    start: offset,
    type,
  };
}

export function validateMp4Structure(buf) {
  if (!Buffer.isBuffer(buf)) {
    throw new Error("MP4 validation requires a Buffer.");
  }
  if (buf.length < 24) {
    throw new Error("Truncated MP4 video file.");
  }
  if (buf.length > MAX_MP4_BYTES) {
    throw new Error(
      `MP4 video exceeds maximum size limit (${buf.length} > ${MAX_MP4_BYTES} decimal bytes).`,
    );
  }
  if (!isMp4Signature(buf)) {
    throw new Error("Invalid MP4 signature: file must begin with an ISO-BMFF `ftyp` box.");
  }

  const state = {
    boxCount: 0,
    mdatPayloadBytes: 0,
    sawFtyp: false,
    sawMoov: false,
    sawMdat: false,
    tracks: [],
  };

  function bumpBox() {
    state.boxCount += 1;
    if (state.boxCount > MAX_MP4_BOXES) {
      throw new Error(`MP4 exceeds maximum parsed box count (${MAX_MP4_BOXES}).`);
    }
  }

  function parseChildren(start, end, depth, visitor) {
    if (depth > MAX_MP4_DEPTH) {
      throw new Error(`MP4 exceeds maximum box nesting depth (${MAX_MP4_DEPTH}).`);
    }
    let pos = start;
    while (pos < end) {
      bumpBox();
      const box = readBoxHeader(buf, pos, end);
      visitor(box, depth);
      pos = box.end;
    }
  }

  function parseStsd(stsdBox, trackInfo, depth) {
    // stsd is a FullBox: version(1) + flags(3) + entry_count(4)
    if (stsdBox.bodyEnd - stsdBox.bodyStart < 8) {
      throw new Error("Truncated MP4 `stsd` box.");
    }
    const entryCount = buf.readUInt32BE(stsdBox.bodyStart + 4);
    if (entryCount === 0 || entryCount > 64) {
      throw new Error(`Invalid MP4 \`stsd\` entry_count (${entryCount}).`);
    }
    let pos = stsdBox.bodyStart + 8;
    for (let i = 0; i < entryCount; i++) {
      if (pos >= stsdBox.bodyEnd) {
        throw new Error("Truncated MP4 `stsd` sample entry list.");
      }
      bumpBox();
      const entry = readBoxHeader(buf, pos, stsdBox.bodyEnd);
      trackInfo.sampleEntries.push(entry.type);

      if (entry.type === "avc1") {
        // ISO/IEC 14496-12 VisualSampleEntry fixed body before child boxes: 78 bytes
        // (8B SampleEntry + 16B pre_defined/reserved + 2B width + 2B height + 50B fields)
        if (entry.bodyEnd - entry.bodyStart < 78) {
          throw new Error("Truncated MP4 `avc1` VisualSampleEntry header.");
        }
        const width = buf.readUInt16BE(entry.bodyStart + 24);
        const height = buf.readUInt16BE(entry.bodyStart + 26);
        if (width <= 0 || height <= 0) {
          throw new Error(`Invalid MP4 \`avc1\` dimensions (${width}x${height}).`);
        }
        trackInfo.width = width;
        trackInfo.height = height;
        trackInfo.hasAvc1 = true;

        parseChildren(entry.bodyStart + 78, entry.bodyEnd, depth + 1, (child) => {
          if (child.type === "avcC") {
            const payloadLen = child.bodyEnd - child.bodyStart;
            if (payloadLen < 7) {
              throw new Error("Truncated MP4 `avcC` decoder configuration record.");
            }
            const configVersion = buf[child.bodyStart];
            if (configVersion !== 1) {
              throw new Error(`Unsupported MP4 \`avcC\` configurationVersion (${configVersion}).`);
            }
            trackInfo.hasAvcC = true;
          }
        });
      }
      pos = entry.end;
    }
  }

  function parseTrack(trakBox, depth) {
    const trackInfo = {
      handlerType: null,
      hasAvc1: false,
      hasAvcC: false,
      height: 0,
      sampleEntries: [],
      sawHdlr: false,
      sawMdia: false,
      sawMinf: false,
      sawStbl: false,
      sawStsd: false,
      width: 0,
    };

    parseChildren(trakBox.bodyStart, trakBox.bodyEnd, depth + 1, (child, d1) => {
      if (child.type === "mdia") {
        if (trackInfo.sawMdia) {
          throw new Error("Duplicate `mdia` box inside MP4 `trak`.");
        }
        trackInfo.sawMdia = true;
        parseChildren(child.bodyStart, child.bodyEnd, d1 + 1, (mChild, d2) => {
          if (mChild.type === "hdlr") {
            if (trackInfo.sawHdlr) {
              throw new Error("Duplicate `hdlr` box inside MP4 `mdia`.");
            }
            trackInfo.sawHdlr = true;
            // hdlr FullBox: version(1)+flags(3)+pre_defined(4)+handler_type(4)
            if (mChild.bodyEnd - mChild.bodyStart < 12) {
              throw new Error("Truncated MP4 `hdlr` box.");
            }
            trackInfo.handlerType = buf.toString("ascii", mChild.bodyStart + 8, mChild.bodyStart + 12);
          } else if (mChild.type === "minf") {
            if (trackInfo.sawMinf) {
              throw new Error("Duplicate `minf` box inside MP4 `mdia`.");
            }
            trackInfo.sawMinf = true;
            parseChildren(mChild.bodyStart, mChild.bodyEnd, d2 + 1, (minfChild, d3) => {
              if (minfChild.type === "stbl") {
                if (trackInfo.sawStbl) {
                  throw new Error("Duplicate `stbl` box inside MP4 `minf`.");
                }
                trackInfo.sawStbl = true;
                parseChildren(minfChild.bodyStart, minfChild.bodyEnd, d3 + 1, (stblChild, d4) => {
                  if (stblChild.type === "stsd") {
                    if (trackInfo.sawStsd) {
                      throw new Error("Duplicate `stsd` box inside MP4 `stbl`.");
                    }
                    trackInfo.sawStsd = true;
                    parseStsd(stblChild, trackInfo, d4 + 1);
                  }
                });
              }
            });
          }
        });
      }
    });

    state.tracks.push(trackInfo);
  }

  // Top-level walk
  parseChildren(0, buf.length, 0, (topBox, depth) => {
    if (topBox.start === 0 && topBox.type !== "ftyp") {
      throw new Error("Invalid MP4: first top-level box must be `ftyp`.");
    }
    if (topBox.type === "ftyp") {
      if (topBox.bodyEnd - topBox.bodyStart < 8) {
        throw new Error("Truncated MP4 `ftyp` box.");
      }
      state.sawFtyp = true;
    } else if (topBox.type === "moof") {
      throw new Error("Fragmented MP4 (`moof` box) is rejected; re-mux with non-fragmented `-movflags +faststart`.");
    } else if (topBox.type === "mdat") {
      state.sawMdat = true;
      state.mdatPayloadBytes += topBox.bodyEnd - topBox.bodyStart;
    } else if (topBox.type === "moov") {
      if (state.sawMoov) {
        throw new Error("Duplicate top-level `moov` box in MP4.");
      }
      state.sawMoov = true;
      parseChildren(topBox.bodyStart, topBox.bodyEnd, depth + 1, (moovChild, d1) => {
        if (moovChild.type === "mvex") {
          throw new Error("Fragmented MP4 (`mvex` box) is rejected; use non-fragmented MP4.");
        }
        if (moovChild.type === "trak") {
          parseTrack(moovChild, d1);
        }
      });
    }
  });

  if (!state.sawFtyp || !state.sawMoov || !state.sawMdat) {
    throw new Error("Incomplete MP4 container (requires `ftyp`, `moov`, and `mdat` boxes).");
  }
  if (state.mdatPayloadBytes <= 0) {
    throw new Error("Empty MP4 `mdat` payload.");
  }

  const videoTracks = state.tracks.filter((t) => t.handlerType === "vide");
  if (videoTracks.length !== 1) {
    throw new Error(
      `MP4 must declare exactly one video track (\`vide\`), found ${videoTracks.length}.`,
    );
  }
  const vt = videoTracks[0];
  for (const codec of vt.sampleEntries) {
    if (codec !== "avc1") {
      const hint = UNSUPPORTED_VIDEO_CODECS.has(codec)
        ? "re-encode to H.264 (`avc1`, yuv420p) for dependable GitHub inline playback"
        : "only H.264 (`avc1`) video sample entries are supported";
      throw new Error(`Unsupported MP4 video codec "${codec}": ${hint}.`);
    }
  }
  if (!vt.hasAvc1 || !vt.hasAvcC) {
    throw new Error(
      "MP4 video track must contain an H.264 `avc1` sample entry with a valid `avcC` configuration box.",
    );
  }

  return {
    box_count: state.boxCount,
    codec: "avc1",
    format: "mp4",
    height: vt.height,
    kind: "video",
    size_bytes: buf.length,
    width: vt.width,
  };
}
