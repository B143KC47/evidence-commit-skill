/**
 * code_quotes.mjs — Deterministic tree-bound Git blob source quotation (Decision A, Q01–Q07).
 * Quotes exact raw bytes directly from frozen Git objects (never materialized checkouts).
 */

import { spawnSync } from "node:child_process";
import { assertGitOid, assertValidUnicodeString, sha256Hex } from "./canonical.mjs";

export const MAX_QUOTES_PER_COMMIT = 4;
export const MAX_LINES_PER_QUOTE = 12;
export const MAX_TOTAL_QUOTE_LINES = 40;
export const MAX_BYTES_PER_QUOTE = 2048;
export const MAX_TOTAL_QUOTE_BYTES = 8192;
export const MAX_SOURCE_BLOB_BYTES = 8 * 1024 * 1024; // 8 MiB pre-read cap
export const MAX_QUOTE_NOTE_CODE_POINTS = 160;

const UNRESERVED_PATH_BYTE = (b) =>
  (b >= 0x41 && b <= 0x5a) || // A-Z
  (b >= 0x61 && b <= 0x7a) || // a-z
  (b >= 0x30 && b <= 0x39) || // 0-9
  b === 0x2d || // -
  b === 0x2e || // .
  b === 0x5f || // _
  b === 0x7e; // ~

const FORBIDDEN_NOTE_CTRL_RE =
  /[\x00-\x1f\x7f-\x9f\r\n\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]/u;
const RESERVED_NOTE_TRAILER_RE =
  /(?:^|\s)(?:Evidence-ID|Evidence-Schema|Code-Quote|UI-Evidence|UI-Impact|AI-Planned-By|AI-Implemented-By|AI-Reviewed-By):/i;
const FORBIDDEN_CODE_DISPLAY_CTRL_RE =
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

function cleanGitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function defaultGitRaw(repoRoot, args) {
  const res = spawnSync("git", args, {
    cwd: repoRoot,
    env: cleanGitEnv(),
    encoding: "buffer",
    maxBuffer: MAX_SOURCE_BLOB_BYTES + 1024 * 1024,
    windowsHide: true,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const errText = Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : String(res.stderr || "");
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${errText.trim()}`);
  }
  return res.stdout;
}

export function validateCanonicalRepoPath(rawPath) {
  assertValidUnicodeString(rawPath, "quote-code path");
  if (!rawPath) {
    throw new Error("Invalid --path: must be a non-empty repository-relative path.");
  }
  if (rawPath.includes("\\")) {
    throw new Error(`Invalid --path "${rawPath}": use canonical POSIX '/' separators (backslashes disallowed).`);
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`Invalid --path "${rawPath}": path must be repository-relative.`);
  }
  if (FORBIDDEN_NOTE_CTRL_RE.test(rawPath)) {
    throw new Error("Invalid --path: contains forbidden control, newline, or bidi characters.");
  }
  const parts = rawPath.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new Error(`Invalid --path "${rawPath}": empty, '.', or '..' path segments are forbidden.`);
  }
  return rawPath;
}

export function encodeCodeQuotePath(relPath) {
  validateCanonicalRepoPath(relPath);
  return relPath
    .split("/")
    .map((segment) => {
      const bytes = Buffer.from(segment, "utf8");
      let out = "";
      for (const b of bytes) {
        if (UNRESERVED_PATH_BYTE(b)) {
          out += String.fromCharCode(b);
        } else {
          out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
        }
      }
      return out;
    })
    .join("/");
}

export function decodeCodeQuotePath(encoded) {
  assertValidUnicodeString(encoded, "Code-Quote encoded path");
  if (!encoded || encoded.startsWith("/") || encoded.endsWith("/")) {
    throw new Error(`Invalid Code-Quote encoded path "${encoded}".`);
  }
  const segments = encoded.split("/");
  const decodedSegments = [];
  for (const seg of segments) {
    if (!seg) throw new Error(`Invalid Code-Quote encoded path "${encoded}": empty segment.`);
    const outBytes = [];
    for (let i = 0; i < seg.length; i++) {
      const ch = seg[i];
      if (ch === "%") {
        const hex = seg.slice(i + 1, i + 3);
        if (!/^[0-9A-F]{2}$/.test(hex)) {
          throw new Error(
            `Invalid Code-Quote encoded path "${encoded}": percent escapes must use two uppercase hex digits.`,
          );
        }
        const byteVal = Number.parseInt(hex, 16);
        if (UNRESERVED_PATH_BYTE(byteVal)) {
          throw new Error(
            `Invalid Code-Quote encoded path "${encoded}": non-canonical escape "%${hex}" for unreserved character.`,
          );
        }
        outBytes.push(byteVal);
        i += 2;
      } else {
        const code = seg.charCodeAt(i);
        if (code > 0x7f || !UNRESERVED_PATH_BYTE(code)) {
          throw new Error(
            `Invalid Code-Quote encoded path "${encoded}": unencoded forbidden character "${ch}".`,
          );
        }
        outBytes.push(code);
      }
    }
    const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let decodedSeg;
    try {
      decodedSeg = dec.decode(Buffer.from(outBytes));
    } catch {
      throw new Error(`Invalid Code-Quote encoded path "${encoded}": invalid UTF-8 percent sequence.`);
    }
    decodedSegments.push(decodedSeg);
  }
  const fullPath = decodedSegments.join("/");
  validateCanonicalRepoPath(fullPath);
  if (encodeCodeQuotePath(fullPath) !== encoded) {
    throw new Error(`Invalid Code-Quote encoded path "${encoded}": not canonically encoded.`);
  }
  return fullPath;
}

export function formatCodeQuoteTrailer(quote) {
  return `Code-Quote: ${quote.ref}:${encodeCodeQuotePath(quote.path)}#L${quote.start_line}-L${quote.end_line}`;
}

export function parseCodeQuoteTrailer(rawValue) {
  const m = /^([PT]):([^\s#]+)#L([1-9]\d*)-L([1-9]\d*)$/.exec(String(rawValue ?? ""));
  if (!m) {
    throw new Error(`Invalid Code-Quote trailer syntax: "${rawValue}".`);
  }
  const [, ref, encodedPath, startStr, endStr] = m;
  const relPath = decodeCodeQuotePath(encodedPath);
  const startLine = Number(startStr);
  const endLine = Number(endStr);
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || endLine < startLine) {
    throw new Error(`Invalid Code-Quote trailer line range: "${rawValue}".`);
  }
  return { end_line: endLine, path: relPath, ref, start_line: startLine };
}

export function parseLineRange(rawRange) {
  assertValidUnicodeString(rawRange, "lines");
  const m = /^([1-9]\d*)-([1-9]\d*)$/.exec(rawRange);
  if (!m) {
    throw new Error(
      `Invalid --lines "${rawRange}": expected one-based inclusive "N-M" (e.g., 42-48 or 42-42).`,
    );
  }
  const startLine = Number(m[1]);
  const endLine = Number(m[2]);
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || endLine < startLine) {
    throw new Error(`Invalid --lines "${rawRange}": end line must be >= start line.`);
  }
  const span = endLine - startLine + 1;
  if (span > MAX_LINES_PER_QUOTE) {
    throw new Error(
      `Quotation line range ${startLine}-${endLine} spans ${span} lines, exceeding maximum ${MAX_LINES_PER_QUOTE} lines per quotation.`,
    );
  }
  return { endLine, startLine };
}

export function validateQuoteNote(rawNote, scanPrivacyFn) {
  assertValidUnicodeString(rawNote, "note");
  if (rawNote.length === 0) {
    throw new Error("Invalid --note: cannot be empty; omit --note when no note is needed.");
  }
  if (/^\s|\s$/.test(rawNote)) {
    throw new Error("Invalid --note: leading or trailing whitespace is forbidden (do not pad).");
  }
  if (FORBIDDEN_NOTE_CTRL_RE.test(rawNote)) {
    throw new Error("Invalid --note: contains CR, LF, NUL, control, zero-width, or bidi characters.");
  }
  const codePoints = [...rawNote].length;
  if (codePoints > MAX_QUOTE_NOTE_CODE_POINTS) {
    throw new Error(
      `Invalid --note: exceeds ${MAX_QUOTE_NOTE_CODE_POINTS} Unicode code points (${codePoints}).`,
    );
  }
  if (RESERVED_NOTE_TRAILER_RE.test(rawNote)) {
    throw new Error("Invalid --note: must not contain reserved commit trailer keywords.");
  }
  if (rawNote.includes("<!--") || rawNote.includes("-->")) {
    throw new Error("Invalid --note: must not contain HTML comment markers.");
  }
  if (scanPrivacyFn) {
    scanPrivacyFn(rawNote, "code_quote_note");
  }
  return rawNote;
}

/**
 * Exact LF-delimited line indexer preserving CRLF, UTF-8 BOM, and final unterminated lines
 * in exact Buffer byte offsets without creating a phantom empty line after a terminal LF (Q04).
 */
export function splitSourceLinesExact(buf) {
  if (!Buffer.isBuffer(buf)) {
    throw new Error("splitSourceLinesExact requires a Buffer.");
  }
  const lines = [];
  let start = 0;
  let lineNo = 1;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      lines.push({ end_byte: i + 1, line: lineNo++, start_byte: start });
      start = i + 1;
    }
  }
  if (start < buf.length) {
    lines.push({ end_byte: buf.length, line: lineNo++, start_byte: start });
  }
  return lines;
}

export function decodeSourceQuoteDisplay(
  rawSlice,
  contextLabel,
  scanPrivacyFn,
  { allowLeadingBom = false } = {},
) {
  if (rawSlice.includes(0)) {
    throw new Error(`${contextLabel} contains NUL byte (binary file rejected).`);
  }
  const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text;
  try {
    text = dec.decode(rawSlice);
  } catch {
    throw new Error(`${contextLabel} contains invalid UTF-8 bytes and cannot be quoted.`);
  }
  // Check for bare CR (CR not immediately followed by LF)
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x0d && text.charCodeAt(i + 1) !== 0x0a) {
      throw new Error(`${contextLabel} contains bare CR character and cannot be rendered safely.`);
    }
  }
  // Strip single leading UTF-8 BOM only when quoting from byte 0 of the file (Low #3)
  const withoutBomForCtrl = allowLeadingBom && text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (FORBIDDEN_CODE_DISPLAY_CTRL_RE.test(withoutBomForCtrl)) {
    throw new Error(
      `${contextLabel} contains forbidden C0/C1 control or Unicode bidi-override characters.`,
    );
  }
  if (scanPrivacyFn) {
    scanPrivacyFn(text, contextLabel);
  }
  // Normalize CRLF -> LF and strip at most one trailing newline for clean Markdown fence display
  return withoutBomForCtrl.replace(/\r\n/g, "\n").replace(/\n$/, "");
}

function resolveBlobInFrozenTree(repoRoot, frozenOid, relPath, gitRaw = defaultGitRaw) {
  assertGitOid(frozenOid, "frozen_oid");
  const expectedPathBytes = Buffer.from(relPath, "utf8");
  const outBuf = gitRaw(repoRoot, [
    "--no-replace-objects",
    "--literal-pathspecs",
    "ls-tree",
    "-z",
    "--full-tree",
    frozenOid,
    "--",
    relPath,
  ]);
  const records = [];
  let start = 0;
  for (let i = 0; i < outBuf.length; i++) {
    if (outBuf[i] === 0x00) {
      if (i > start) records.push(outBuf.subarray(start, i));
      start = i + 1;
    }
  }
  if (records.length === 0) {
    throw new Error(`Path "${relPath}" does not exist in frozen Git object ${frozenOid.slice(0, 12)}.`);
  }
  if (records.length > 1) {
    throw new Error(`Ambiguous ls-tree resolution for path "${relPath}" (${records.length} entries).`);
  }
  const rec = records[0];
  const tabIdx = rec.indexOf(0x09);
  if (tabIdx === -1) {
    throw new Error(`Malformed ls-tree entry for "${relPath}".`);
  }
  const metaStr = rec.subarray(0, tabIdx).toString("ascii").trim();
  const pathBytes = rec.subarray(tabIdx + 1);
  if (!pathBytes.equals(expectedPathBytes)) {
    throw new Error(
      `Case-sensitive exact path mismatch for "${relPath}" (found "${pathBytes.toString("utf8")}").`,
    );
  }
  const [mode, type, oid] = metaStr.split(/\s+/);
  if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
    throw new Error(
      `Path "${relPath}" has mode=${mode} type=${type}; only regular file blobs (100644/100755) can be quoted.`,
    );
  }
  assertGitOid(oid, `blob_oid(${relPath})`);
  return oid;
}

export function extractFrozenBlobQuote({
  repoRoot,
  frozenOid,
  ref,
  rawPath,
  startLine,
  endLine,
  note = undefined,
  scanPrivacyFn = null,
  gitRaw = defaultGitRaw,
}) {
  if (ref !== "P" && ref !== "T") {
    throw new Error(`Invalid --ref "${ref}": must be exactly "P" or "T".`);
  }
  const relPath = validateCanonicalRepoPath(rawPath);
  const cleanNote = note !== undefined ? validateQuoteNote(note, scanPrivacyFn) : undefined;
  const blobOid = resolveBlobInFrozenTree(repoRoot, frozenOid, relPath, gitRaw);

  const sizeOut = gitRaw(repoRoot, ["--no-replace-objects", "cat-file", "-s", blobOid])
    .toString("ascii")
    .trim();
  const blobSize = Number(sizeOut);
  if (!Number.isSafeInteger(blobSize) || blobSize < 0) {
    throw new Error(`Invalid blob size reported for ${blobOid}.`);
  }
  if (blobSize > MAX_SOURCE_BLOB_BYTES) {
    throw new Error(
      `Source blob "${relPath}" (${blobSize} bytes) exceeds ${MAX_SOURCE_BLOB_BYTES}-byte safety cap.`,
    );
  }

  const blobBuf = gitRaw(repoRoot, ["--no-replace-objects", "cat-file", "blob", blobOid]);
  if (blobBuf.length !== blobSize) {
    throw new Error(`Blob byte length mismatch for "${relPath}" (${blobBuf.length} != ${blobSize}).`);
  }
  if (blobBuf.includes(0)) {
    throw new Error(`Binary file "${relPath}" (contains NUL byte) cannot be quoted.`);
  }

  // Validate entire blob is valid UTF-8 so offsets align with clean source text
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(blobBuf);
  } catch {
    throw new Error(`Non-UTF-8 source blob "${relPath}" cannot be quoted.`);
  }

  const lines = splitSourceLinesExact(blobBuf);
  if (lines.length === 0) {
    throw new Error(`Source blob "${relPath}" is empty (0 lines); cannot quote lines ${startLine}-${endLine}.`);
  }
  if (endLine > lines.length) {
    throw new Error(
      `Line range ${startLine}-${endLine} exceeds file length (${lines.length} lines) in ${ref}:${relPath}.`,
    );
  }

  const startByte = lines[startLine - 1].start_byte;
  const endByte = lines[endLine - 1].end_byte;
  const slice = blobBuf.subarray(startByte, endByte);
  if (slice.length === 0) {
    throw new Error(`Extracted slice for ${ref}:${relPath}#L${startLine}-L${endLine} is empty.`);
  }
  if (slice.length > MAX_BYTES_PER_QUOTE) {
    throw new Error(
      `Extracted quotation ${ref}:${relPath}#L${startLine}-L${endLine} (${slice.length} bytes) exceeds ${MAX_BYTES_PER_QUOTE}-byte limit.`,
    );
  }

  const displayText = decodeSourceQuoteDisplay(
    slice,
    `code_quote(${ref}:${relPath}#L${startLine}-L${endLine})`,
    scanPrivacyFn,
    { allowLeadingBom: startByte === 0 },
  );
  const digest = sha256Hex(slice);

  const record = {
    blob_oid: blobOid,
    end_byte: endByte,
    end_line: endLine,
    ...(cleanNote !== undefined ? { note: cleanNote } : {}),
    path: relPath,
    ref,
    sha256: digest,
    start_byte: startByte,
    start_line: startLine,
  };

  return { displayText, record };
}

export function assertSourceQuoteBudgets(quotes) {
  if (quotes.length > MAX_QUOTES_PER_COMMIT) {
    throw new Error(
      `Too many code quotations (${quotes.length}); maximum is ${MAX_QUOTES_PER_COMMIT} per commit.`,
    );
  }
  let totalLines = 0;
  let totalBytes = 0;
  const seen = new Set();
  for (const q of quotes) {
    const key = `${q.ref}\0${q.path}\0${q.start_line}\0${q.end_line}`;
    if (seen.has(key)) {
      throw new Error(
        `Duplicate code quotation ${q.ref}:${q.path}#L${q.start_line}-L${q.end_line} is rejected.`,
      );
    }
    seen.add(key);
    const lines = q.end_line - q.start_line + 1;
    const bytes = q.end_byte - q.start_byte;
    if (lines > MAX_LINES_PER_QUOTE) {
      throw new Error(
        `Code quotation ${q.ref}:${q.path}#L${q.start_line}-L${q.end_line} exceeds ${MAX_LINES_PER_QUOTE} lines.`,
      );
    }
    if (bytes > MAX_BYTES_PER_QUOTE) {
      throw new Error(
        `Code quotation ${q.ref}:${q.path}#L${q.start_line}-L${q.end_line} exceeds ${MAX_BYTES_PER_QUOTE} bytes.`,
      );
    }
    totalLines += lines;
    totalBytes += bytes;
  }
  if (totalLines > MAX_TOTAL_QUOTE_LINES) {
    throw new Error(
      `Total quoted lines (${totalLines}) exceeds commit budget of ${MAX_TOTAL_QUOTE_LINES} lines.`,
    );
  }
  if (totalBytes > MAX_TOTAL_QUOTE_BYTES) {
    throw new Error(
      `Total quoted bytes (${totalBytes}) exceeds commit budget of ${MAX_TOTAL_QUOTE_BYTES} bytes.`,
    );
  }
}

export function revalidateSourceQuotes({
  repoRoot,
  parentOid,
  treeOid,
  quotes,
  scanPrivacyFn = null,
  gitRaw = defaultGitRaw,
}) {
  assertSourceQuoteBudgets(quotes);
  const displayTexts = [];
  for (const q of quotes) {
    const frozenOid = q.ref === "P" ? parentOid : treeOid;
    if (!frozenOid) {
      throw new Error(`Cannot revalidate ${q.ref} code quotation without ${q.ref === "P" ? "parent" : "tree"} OID.`);
    }
    const { record, displayText } = extractFrozenBlobQuote({
      endLine: q.end_line,
      frozenOid,
      gitRaw,
      note: q.note,
      rawPath: q.path,
      ref: q.ref,
      repoRoot,
      scanPrivacyFn,
      startLine: q.start_line,
    });
    if (
      record.blob_oid !== q.blob_oid ||
      record.start_byte !== q.start_byte ||
      record.end_byte !== q.end_byte ||
      record.sha256 !== q.sha256
    ) {
      throw new Error(
        `Code quotation integrity mismatch on ${q.ref}:${q.path}#L${q.start_line}-L${q.end_line}: re-extracted blob/offsets/digest drifted.`,
      );
    }
    displayTexts.push(displayText);
  }
  return displayTexts;
}

const EXT_TO_LANG = new Map([
  [".cjs", "javascript"],
  [".css", "css"],
  [".go", "go"],
  [".html", "html"],
  [".java", "java"],
  [".js", "javascript"],
  [".json", "json"],
  [".jsx", "jsx"],
  [".lean", "lean"],
  [".md", "markdown"],
  [".mjs", "javascript"],
  [".py", "python"],
  [".rs", "rust"],
  [".sh", "bash"],
  [".sql", "sql"],
  [".toml", "toml"],
  [".ts", "typescript"],
  [".tsx", "tsx"],
  [".yaml", "yaml"],
  [".yml", "yaml"],
]);

export function guessCodeFenceLang(relPath) {
  const dot = relPath.lastIndexOf(".");
  if (dot < 0) return "text";
  return EXT_TO_LANG.get(relPath.slice(dot).toLowerCase()) || "text";
}
