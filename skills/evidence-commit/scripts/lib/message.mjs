/**
 * message.mjs — Zero-hex Verified commit message codec, privacy gate, and minimal diff quote selector.
 */

import os from "node:os";
import { isTestOrFixturePath, normalizeRepoRelPath, parseCodeQuoteTrailer } from "./git_tree.mjs";
import { formatUiMediaTrailer, parseUiMediaTrailer } from "./media.mjs";
import { formatPosixTokens, parsePosixTokens } from "./shell_tokens.mjs";

export const ALLOWED_PLATFORMS = new Set(["darwin", "linux", "win32"]);

const FORBIDDEN_SINGLELINE_CTRL_RE =
  /[\x00-\x1f\x7f-\x9f\r\n\u00ad\u034f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/u;
const FORBIDDEN_LINE_OUTPUT_CTRL_RE =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\r\n\u00ad\u034f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/u;
const FORBIDDEN_MULTILINE_CTRL_RE =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\r\u00ad\u034f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/u;

const RESERVED_AUTHOR_LINE_RE =
  /(?:^|\n)\s*(?:Verified\s*\(|Code-Quote:|UI-Media:|UI-Evidence:|Evidence-ID:|Evidence-Schema:|AI-Planned-By:|AI-Implemented-By:|AI-Reviewed-By:)/i;

const SECRET_PATTERNS = [
  { category: "api_secret", re: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/ },
  { category: "github_token", re: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
  { category: "github_fine_grained_pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { category: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { category: "private_key_block", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { category: "bearer_token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/ },
];

function buildSensitiveRoots() {
  const roots = new Set();
  for (const raw of [os.homedir(), os.tmpdir()]) {
    if (!raw || raw.length < 4) continue;
    roots.add(raw.toLowerCase());
    roots.add(raw.replace(/\\/g, "/").toLowerCase());
  }
  return [...roots];
}

const SENSITIVE_LOWER_ROOTS = buildSensitiveRoots();

export function stripInlineCodeSpans(text) {
  const str = String(text ?? "");
  let out = "";
  let i = 0;
  while (i < str.length) {
    if (str[i] === "`") {
      let tickCount = 0;
      while (i + tickCount < str.length && str[i + tickCount] === "`") tickCount++;
      let j = i + tickCount;
      let closed = -1;
      while (j < str.length) {
        if (str[j] === "`") {
          let run = 0;
          while (j + run < str.length && str[j + run] === "`") run++;
          if (run === tickCount) {
            closed = j + run;
            break;
          }
          j += run;
        } else {
          j++;
        }
      }
      if (closed !== -1) {
        // Preserve newlines as spaces/newlines? Keep line count intact, blank out content!
        out += str.slice(i, closed).replace(/[^\n]/g, " ");
        i = closed;
        continue;
      }
      out += "`".repeat(tickCount);
      i += tickCount;
      continue;
    }
    out += str[i++];
  }
  return out;
}

export function containsTempOrHomePath(lineText) {
  const lower = String(lineText ?? "").toLowerCase();
  const slash = lower.replace(/\\/g, "/");
  for (const r of SENSITIVE_LOWER_ROOTS) {
    if (lower.includes(r) || slash.includes(r)) return true;
  }
  return /\bevc(?:ommit)?-(?:snap|base|ovl|idx|replay|pr)-/i.test(lineText);
}

export function scanPublicTextPrivacy(text, label = "text") {
  const home = os.homedir();
  const homeVariants = home
    ? [home.toLowerCase(), home.replace(/\\/g, "/").toLowerCase()].filter((x) => x.length >= 4)
    : [];
  const lines = String(text ?? "").split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const lower = line.toLowerCase();
    let decodedLower = lower;
    try {
      decodedLower = decodeURIComponent(lower);
    } catch {
      // ignore invalid URI escapes
    }
    for (const hv of homeVariants) {
      if (lower.includes(hv) || decodedLower.includes(hv)) {
        throw new Error(
          `Privacy gate blocked ${label} at line ${idx + 1}: matched [local_home_path].`,
        );
      }
    }
    if (
      /[A-Za-z]:(?:\\+|\/+)Users(?:\\+|\/+)[^\\/\s"']+/i.test(line) ||
      /(?:^|[\s"'=(])file:\/\/\/[A-Za-z]:\/users\/[^/\s"']+/i.test(line) ||
      /(?:^|[\s"'=(])\/Users\/[^/\s"']+\//.test(line) ||
      /(?:^|[\s"'=(])\/home\/[^/\s"']+\//.test(line)
    ) {
      throw new Error(
        `Privacy gate blocked ${label} at line ${idx + 1}: matched [user_directory_path].`,
      );
    }
    for (const pat of SECRET_PATTERNS) {
      if (pat.re.test(line)) {
        throw new Error(
          `Privacy gate blocked ${label} at line ${idx + 1}: matched [${pat.category}].`,
        );
      }
    }
  }
}

export function assertNoReservedMarkers(text, label = "text", { allowInsideInlineCode = true } = {}) {
  const s = allowInsideInlineCode ? stripInlineCodeSpans(text) : String(text ?? "");
  if (
    /<!--\s*evc:media:/i.test(s) ||
    /<!--\s*evidence-commit-report:/i.test(s) ||
    /<HOSTED_(?:VIDEO_)?ASSET/i.test(s)
  ) {
    throw new Error(`Invalid ${label}: contains reserved verification report marker.`);
  }
}

export function parseAuthorCommitMessage(paragraphs) {
  const joined = paragraphs
    .map((p, idx) => {
      const s = String(p ?? "");
      return (idx === 0 ? s.replace(/^\uFEFF/, "") : s).replace(/\r\n/g, "\n").trim();
    })
    .filter(Boolean)
    .join("\n\n");

  if (!joined) {
    throw new Error('Missing commit message: pass `-m "<subject>"` (or `-F <file>`).');
  }
  if (FORBIDDEN_MULTILINE_CTRL_RE.test(joined)) {
    throw new Error("Commit message contains bare CR, control, or Unicode bidi characters.");
  }
  assertNoReservedMarkers(joined, "commit_message", { allowInsideInlineCode: true });
  if (RESERVED_AUTHOR_LINE_RE.test(stripInlineCodeSpans(joined))) {
    throw new Error(
      "Commit message must not manually include reserved `Verified (` blocks or `Code-Quote:` / `UI-Media:` / `AI-*:` trailers.",
    );
  }

  const firstNewline = joined.indexOf("\n");
  const subject = (firstNewline === -1 ? joined : joined.slice(0, firstNewline)).trim();
  const rest = firstNewline === -1 ? "" : joined.slice(firstNewline + 1).trim();

  if (!subject || subject.length > 240 || FORBIDDEN_SINGLELINE_CTRL_RE.test(subject)) {
    throw new Error("Commit subject line must be 1..240 single-line printable characters.");
  }
  if (rest.length > 4000) {
    throw new Error(`Commit body exceeds 4000 characters (${rest.length}); keep commit prose minimal or put explanations in code/tests.`);
  }

  scanPublicTextPrivacy(subject, "commit_subject");
  if (rest) scanPublicTextPrivacy(rest, "commit_body");
  return { authorBody: rest, subject };
}

export function parseContributorSpecs(rawList, flagLabel = "--reviewed-by") {
  if (!rawList || rawList.length === 0) return [];
  const byKey = new Map();
  for (const raw of rawList) {
    const str = String(raw ?? "").trim();
    if (!str || FORBIDDEN_SINGLELINE_CTRL_RE.test(str) || !/^[\x20-\x7e]+$/.test(str)) {
      throw new Error(`Invalid ${flagLabel}: expected printable ASCII "<model> via <harness>".`);
    }
    const m = /^(.+?)\s+via\s+(.+)$/i.exec(str);
    if (!m) {
      throw new Error(`Invalid ${flagLabel} "${str}": expected "<model> via <harness>".`);
    }
    const model = m[1].replace(/\s+/g, " ").trim();
    const harness = m[2].replace(/\s+/g, " ").trim();
    if (!model || !harness || model.length > 80 || harness.length > 80 || /[`|<>]/.test(model + harness)) {
      throw new Error(`Invalid ${flagLabel} "${str}": model/harness must be concise and free of backticks/pipes.`);
    }
    scanPublicTextPrivacy(`${model} via ${harness}`, flagLabel);
    const key = `${model.toLowerCase()}\0${harness.toLowerCase()}`;
    if (!byKey.has(key)) byKey.set(key, { harness, model });
  }
  return [...byKey.values()].sort((a, b) =>
    a.model.toLowerCase() !== b.model.toLowerCase()
      ? a.model.toLowerCase() < b.model.toLowerCase()
        ? -1
        : 1
      : a.harness.toLowerCase() < b.harness.toLowerCase()
        ? -1
        : 1,
  );
}

export function normalizeLineForComparison(lineText) {
  return String(lineText ?? "")
    .replace(/\s*\(\d+(?:\.\d+)?\s*m?s\)\s*$/i, "")
    .replace(/\bduration_ms:\s*\d+(?:\.\d+)?\b/gi, "duration_ms: <ms>")
    .replace(/\b\d+(?:\.\d+)?\s*ms\b/gi, "<ms>")
    .replace(/\b0x[0-9a-fA-F]{4,}\b/g, "0xADDR")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function isLowSignalLine(lineText) {
  const t = String(lineText ?? "");
  const trimmed = t.trim();
  if (!trimmed) return true;
  if (/^(?:TAP version \d+|1\.\.\d+|#\s*Subtest:|---|\.\.\.)$/i.test(trimmed)) return true;
  if (/^(?:#|ℹ|i)\s*(?:tests|suites)\s+\d+$/i.test(trimmed)) return true;
  if (/^(?:#|ℹ|i)\s*(?:skipped|todo|cancelled|fail)\s+0$/i.test(trimmed)) return true;
  if (/^(?:(?:#|ℹ|i)\s*)?duration_ms\b/i.test(trimmed)) return true;
  if (/^(?:type|failureType|operator|code|name|stack):\s*\S/i.test(trimmed)) return true;
  if (/^(?:✖|×)\s*failing tests:\s*$/i.test(trimmed)) return true;
  if (/^\s+at\s+\S/.test(t) || /^(?:file:\/\/\/|node:internal\b|location:\s*)/.test(trimmed)) return true;
  if (/^[}\]);,\^]+$/.test(trimmed)) return true;
  if (containsTempOrHomePath(t)) return true;
  return false;
}

function scrubTempDirTokens(line, scrubDirs) {
  let out = line;
  for (const d of scrubDirs) {
    if (!d) continue;
    const slash = d.replace(/\\/g, "/");
    out = out.replaceAll(d, ".").replaceAll(slash, ".");
  }
  return out;
}

export function decodeCapturedLines(stdoutBuf, stderrBuf, label = "output", { scrubDirs = [] } = {}) {
  const out = [];
  for (const [stream, buf] of [
    ["stdout", stdoutBuf],
    ["stderr", stderrBuf],
  ]) {
    if (!buf || buf.length === 0) continue;
    const rawText = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    const lines = rawText.split("\n");
    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];
      if (line.endsWith("\r")) line = line.slice(0, -1);
      // Strip standard CSI SGR color sequences if a tool ignored NO_COLOR=1, and expand tabs cleanly (`go test`)
      line = line.replace(/\x1b\[[0-9;]*m/g, "").replace(/\t/g, "    ");
      if (scrubDirs.length > 0) line = scrubTempDirTokens(line, scrubDirs);
      if (!line.trim()) continue;
      if (FORBIDDEN_LINE_OUTPUT_CTRL_RE.test(line)) {
        throw new Error(
          `${label} (${stream}:${i + 1}) contains bare CR or control/bidi characters.`,
        );
      }
      out.push({ line: i + 1, stream, text: line });
    }
  }
  if (out.length === 0) {
    throw new Error(`${label} produced zero non-empty output lines; verification probe must emit observable output.`);
  }
  return out;
}

export function assertNonVacuousPass(allLines, pickedQuotes, label = "After") {
  const full = allLines.map((l) => l.text).join("\n");
  if (
    /^(?:#|ℹ|i)\s*(?:pass|tests)\s+0$/im.test(full) ||
    /\b0\s+pass(?:ed|ing)\b/i.test(full) ||
    /\bran\s+0\s+tests\b/i.test(full) ||
    /\bno\s+tests?\s+(?:files?\s+)?found\b/i.test(full) ||
    /\[no\s+tests?\s+(?:files|to\s+run)\]/i.test(full) ||
    /\bcollected\s+0\s+items\b/i.test(full)
  ) {
    throw new Error(`${label} exited 0 with zero passing tests executed; empty or skipped runs cannot verify a commit.`);
  }
  const hasRealAssertion = pickedQuotes.some(
    (q) => !/#\s*(?:SKIP|TODO)\b/i.test(q) && !/^\s*-\s+.*\((?:skipped|todo)\)/i.test(q),
  );
  if (!hasRealAssertion) {
    throw new Error(`${label} quote lines contain only SKIP/TODO directives.`);
  }
}

export function pickSignalQuotes(allLines, counterpartLines = null, selector = null, maxLines = 3) {
  let pool = [];
  if (selector) {
    const re = selector.startsWith("/") && selector.endsWith("/") && selector.length > 2
      ? new RegExp(selector.slice(1, -1))
      : null;
    pool = allLines.filter((l) => (re ? re.test(l.text) : l.text.includes(selector)));
    if (pool.length === 0) {
      throw new Error(`Quote selector "${selector}" matched zero output lines.`);
    }
  } else {
    const deduped = [];
    const seen = new Set();
    for (const l of allLines) {
      if (isLowSignalLine(l.text)) continue;
      const key = normalizeLineForComparison(l.text);
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(l);
    }
    if (deduped.length === 0) {
      const safe = allLines.filter((l) => !containsTempOrHomePath(l.text));
      if (safe.length === 0) {
        throw new Error("Command output contained only local temp/home paths; pass --pick to select a safe line.");
      }
      pool = safe;
    } else if (counterpartLines && counterpartLines.length > 0) {
      const counterSet = new Set(
        counterpartLines
          .filter((l) => !isLowSignalLine(l.text))
          .map((l) => normalizeLineForComparison(l.text)),
      );
      const diff = deduped.filter((l) => !counterSet.has(normalizeLineForComparison(l.text)));
      pool = diff.length > 0 ? diff : deduped;
    } else {
      pool = deduped;
    }
  }

  const chosen = pool.slice(0, maxLines).map((l) => l.text);
  for (const q of chosen) {
    assertNoReservedMarkers(q, "output_quote", { allowInsideInlineCode: true });
    scanPublicTextPrivacy(q, "output_quote");
  }
  return chosen;
}

export function renderVerifiedCommitMessage({
  after,
  authorBody = "",
  before = null,
  codeQuotes = [],
  contributors = { implementation: [], planning: [], review: [] },
  mode = "snapshot",
  overlayPaths = [],
  platform = process.platform,
  subject,
  uiMedia = null,
}) {
  if (!ALLOWED_PLATFORMS.has(platform)) {
    throw new Error(`Unsupported platform "${platform}" (expected linux, win32, or darwin).`);
  }
  const parts = [subject];
  if (authorBody) {
    parts.push("", authorBody);
  }

  const vLines = [`Verified (${mode}, ${platform}):`];
  if (overlayPaths.length > 0) {
    vLines.push(`  overlay: ${overlayPaths.join(", ")}`);
  }
  if (before) {
    vLines.push(`  before (exit ${before.exit_code}): ${formatPosixTokens(before.argv)}`);
    for (const q of before.quotes) {
      vLines.push(`    | ${q}`);
    }
  }
  vLines.push(`  after (exit ${after.exit_code}): ${formatPosixTokens(after.argv)}`);
  for (const q of after.quotes) {
    vLines.push(`    | ${q}`);
  }
  parts.push("", vLines.join("\n"));

  const trailers = [];
  for (const cq of codeQuotes) {
    trailers.push(cq.trailer);
  }
  if (uiMedia) {
    trailers.push(formatUiMediaTrailer(uiMedia));
  }
  for (const p of contributors.planning || []) {
    trailers.push(`AI-Planned-By: ${p.model} via ${p.harness}`);
  }
  for (const imp of contributors.implementation || []) {
    trailers.push(`AI-Implemented-By: ${imp.model} via ${imp.harness}`);
  }
  for (const r of contributors.review || []) {
    trailers.push(`AI-Reviewed-By: ${r.model} via ${r.harness}`);
  }
  if (trailers.length > 0) {
    parts.push("", trailers.join("\n"));
  }

  return `${parts.join("\n")}\n`;
}

export function parseVerifiedCommitBody(rawBody) {
  const normalized = String(rawBody ?? "").replace(/\r\n/g, "\n").trimEnd();
  if (FORBIDDEN_MULTILINE_CTRL_RE.test(normalized)) {
    throw new Error("Commit body contains bare CR, control, or Unicode bidi characters.");
  }
  const firstBreak = normalized.indexOf("\n\n");
  if (firstBreak === -1) {
    throw new Error("Commit body contains no Verified block.");
  }
  const subject = normalized.slice(0, firstBreak).trim();
  if (!subject || subject.length > 240 || FORBIDDEN_SINGLELINE_CTRL_RE.test(subject)) {
    throw new Error("Invalid or multi-line commit subject in Verified commit.");
  }
  const afterSubject = normalized.slice(firstBreak + 2);

  const headerRe = /(?:^|\n\n)Verified \((snapshot|workspace), ([a-z0-9]+)\):\n/g;
  const matches = [...afterSubject.matchAll(headerRe)];
  if (matches.length !== 1) {
    throw new Error(
      matches.length === 0
        ? "Missing `Verified (<mode>, <platform>):` block."
        : "Duplicate `Verified (...)` blocks in commit message.",
    );
  }

  const m = matches[0];
  const headerStart = m.index === 0 ? 0 : m.index + 2;
  const authorBody = m.index === 0 ? "" : afterSubject.slice(0, m.index).trim();
  if (authorBody) {
    assertNoReservedMarkers(authorBody, "commit_author_body", { allowInsideInlineCode: true });
  }
  const mode = m[1];
  const platform = m[2];
  if (!ALLOWED_PLATFORMS.has(platform)) {
    throw new Error(`Unsupported Verified platform "${platform}" (expected linux, win32, or darwin).`);
  }

  const afterHeader = afterSubject.slice(headerStart + `Verified (${mode}, ${platform}):\n`.length);
  const nextBlank = afterHeader.indexOf("\n\n");
  const verifiedBody = nextBlank === -1 ? afterHeader : afterHeader.slice(0, nextBlank);
  const trailerPart = nextBlank === -1 ? "" : afterHeader.slice(nextBlank + 2).trim();

  const vLines = verifiedBody.split("\n");
  let idx = 0;
  let overlayPaths = [];

  if (idx < vLines.length && vLines[idx].startsWith("  overlay: ")) {
    overlayPaths = vLines[idx]
      .slice("  overlay: ".length)
      .split(",")
      .map((s) => {
        const rel = normalizeRepoRelPath(s.trim());
        if (!isTestOrFixturePath(rel)) {
          throw new Error(`Invalid Verified overlay path "${rel}" (must be test/fixture file).`);
        }
        return rel;
      });
    idx += 1;
  }

  let before = null;
  const beforeM = idx < vLines.length ? /^  before \(exit (-?\d+)\): (.+)$/.exec(vLines[idx]) : null;
  if (beforeM) {
    const exitCode = Number(beforeM[1]);
    const argv = parsePosixTokens(beforeM[2]);
    idx += 1;
    const quotes = [];
    while (idx < vLines.length && vLines[idx].startsWith("    | ")) {
      const q = vLines[idx].slice(6);
      if (FORBIDDEN_LINE_OUTPUT_CTRL_RE.test(q)) throw new Error("Control char in before quote.");
      assertNoReservedMarkers(q, "before_quote", { allowInsideInlineCode: true });
      quotes.push(q);
      idx += 1;
    }
    if (quotes.length === 0) throw new Error("Verified before block has zero quote lines.");
    before = { argv, exit_code: exitCode, quotes };
  }
  if (overlayPaths.length > 0 && !before) {
    throw new Error("Verified overlay requires a before block.");
  }

  const afterM = idx < vLines.length ? /^  after \(exit (-?\d+)\): (.+)$/.exec(vLines[idx]) : null;
  if (!afterM) {
    throw new Error("Missing or malformed `  after (exit <code>): ...` in Verified block.");
  }
  const afterExit = Number(afterM[1]);
  if (afterExit !== 0) {
    throw new Error(`Verified after block must have exit 0 (got ${afterExit}).`);
  }
  const afterArgv = parsePosixTokens(afterM[2]);
  idx += 1;
  const afterQuotes = [];
  while (idx < vLines.length && vLines[idx].startsWith("    | ")) {
    const q = vLines[idx].slice(6);
    if (FORBIDDEN_LINE_OUTPUT_CTRL_RE.test(q)) throw new Error("Control char in after quote.");
    assertNoReservedMarkers(q, "after_quote", { allowInsideInlineCode: true });
    afterQuotes.push(q);
    idx += 1;
  }
  if (afterQuotes.length === 0) throw new Error("Verified after block has zero quote lines.");
  if (idx !== vLines.length) {
    throw new Error(`Unexpected trailing line in Verified block: "${vLines[idx]}".`);
  }

  const codeQuotes = [];
  let uiMedia = null;
  const contributors = { implementation: [], planning: [], review: [] };

  if (trailerPart) {
    for (const tLine of trailerPart.split("\n")) {
      if (tLine.startsWith("Code-Quote: ")) {
        codeQuotes.push(parseCodeQuoteTrailer(tLine.slice("Code-Quote: ".length)));
      } else if (tLine.startsWith("UI-Media: ")) {
        if (uiMedia) throw new Error("Duplicate UI-Media trailer.");
        uiMedia = parseUiMediaTrailer(tLine.slice("UI-Media: ".length));
      } else if (tLine.startsWith("AI-Planned-By: ")) {
        contributors.planning.push(...parseContributorSpecs([tLine.slice("AI-Planned-By: ".length)], "AI-Planned-By"));
      } else if (tLine.startsWith("AI-Implemented-By: ")) {
        contributors.implementation.push(
          ...parseContributorSpecs([tLine.slice("AI-Implemented-By: ".length)], "AI-Implemented-By"),
        );
      } else if (tLine.startsWith("AI-Reviewed-By: ")) {
        contributors.review.push(
          ...parseContributorSpecs([tLine.slice("AI-Reviewed-By: ".length)], "AI-Reviewed-By"),
        );
      } else if (/^(?:Co-authored-by|Signed-off-by):\s+\S/.test(tLine) && !FORBIDDEN_SINGLELINE_CTRL_RE.test(tLine)) {
        // Permit standard Git attribution trailers without breaking replay
      } else {
        throw new Error(`Unrecognized trailer line after Verified block: "${tLine}".`);
      }
    }
  }

  return {
    after: { argv: afterArgv, exit_code: afterExit, quotes: afterQuotes },
    authorBody,
    before,
    codeQuotes,
    contributors,
    mode,
    overlayPaths,
    platform,
    subject,
    uiMedia,
  };
}
