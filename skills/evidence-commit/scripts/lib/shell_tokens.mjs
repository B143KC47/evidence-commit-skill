/**
 * shell_tokens.mjs — Bijective POSIX argv token codec & language-agnostic snapshot argv guard.
 */

import os from "node:os";

const FORBIDDEN_TOKEN_CTRL_RE =
  /[\x00-\x1f\x7f-\x9f\u00ad\u034f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/u;

export function normalizeExecutableToken(rawExe) {
  const str = String(rawExe ?? "");
  if (/[/\\]/.test(str)) return str;
  const lower = str.toLowerCase();
  if (lower === "node" || lower === "node.exe") return "node";
  if (lower === "python3.exe") return "python3";
  if (lower === "python.exe") return "python";
  return str;
}

export function assertValidArgvArray(argv, label = "argv") {
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > 128) {
    throw new Error(`Invalid ${label}: expected 1..128 command arguments.`);
  }
  const normalized = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (typeof tok !== "string" || (i === 0 && tok.length === 0) || tok.length > 1024) {
      throw new Error(`Invalid ${label}[${i}]: expected non-empty string <= 1024 chars.`);
    }
    if (FORBIDDEN_TOKEN_CTRL_RE.test(tok)) {
      throw new Error(
        `Invalid ${label}[${i}]: contains newline, NUL, control, or Unicode bidi characters.`,
      );
    }
    normalized.push(i === 0 ? normalizeExecutableToken(tok) : tok);
  }
  return normalized;
}

export function formatPosixTokens(argv) {
  const clean = assertValidArgvArray(argv, "argv");
  return clean.map((tok) => `'${tok.replace(/'/g, "'\\''")}'`).join(" ");
}

export function parsePosixTokens(line) {
  const s = String(line ?? "");
  if (s.length === 0 || s.length > 16384 || FORBIDDEN_TOKEN_CTRL_RE.test(s)) {
    throw new Error("Invalid POSIX token line.");
  }
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && s[i] === " ") i++;
    if (i >= s.length) break;
    let tok = "";
    let sawToken = false;
    while (i < s.length && s[i] !== " ") {
      if (s[i] === "'") {
        sawToken = true;
        i++;
        const closeIdx = s.indexOf("'", i);
        if (closeIdx === -1) {
          throw new Error("Unterminated single quote in command token line.");
        }
        tok += s.slice(i, closeIdx);
        i = closeIdx + 1;
      } else if (s.slice(i, i + 2) === "\\'") {
        sawToken = true;
        tok += "'";
        i += 2;
      } else {
        throw new Error(`Unexpected unquoted character "${s[i]}" in canonical command line.`);
      }
    }
    if (sawToken) tokens.push(tok);
  }
  return assertValidArgvArray(tokens, "parsed_argv");
}

function normSlashLower(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function matchesSensitiveRoot(rawCandidate, sensitiveRoots) {
  const s = String(rawCandidate || "")
    .replace(/^file:\/\/\/?/i, "/")
    .replace(/\\/g, "/")
    .toLowerCase();
  for (const root of sensitiveRoots) {
    if (s === root || s.startsWith(`${root}/`)) return true;
  }
  return false;
}

export function validateSnapshotArgv(
  argv,
  { candidatePathsSet = null, homeDir = os.homedir(), repoRoot = "", tmpDir = os.tmpdir() } = {},
) {
  // Normalize node/python runtime process.execPath if caller passed process.execPath directly
  const preArgv = Array.isArray(argv) ? argv.slice() : argv;
  if (Array.isArray(preArgv) && typeof preArgv[0] === "string") {
    const lowerBase = preArgv[0].replace(/\\/g, "/").split("/").pop()?.toLowerCase();
    if (
      (lowerBase === "node" || lowerBase === "node.exe") &&
      normSlashLower(preArgv[0]) === normSlashLower(process.execPath)
    ) {
      preArgv[0] = "node";
    }
  }

  const clean = assertValidArgvArray(preArgv, "snapshot_argv");
  const sensitiveRoots = [
    normSlashLower(repoRoot),
    normSlashLower(homeDir),
    normSlashLower(tmpDir),
  ].filter((x) => x.length >= 4);

  for (let i = 0; i < clean.length; i++) {
    const tok = clean[i];
    const isShortFlagWithAttachedVal = i > 0 ? /^-[A-Za-z](.+)$/.exec(tok) : null;
    const valCandidate =
      i > 0 && tok.startsWith("--") && tok.includes("=")
        ? tok.slice(tok.indexOf("=") + 1)
        : isShortFlagWithAttachedVal
          ? isShortFlagWithAttachedVal[1]
          : tok;

    if (
      matchesSensitiveRoot(tok, sensitiveRoots) ||
      matchesSensitiveRoot(valCandidate, sensitiveRoots)
    ) {
      throw new Error(
        `Snapshot argv[${i}] references local workspace, temp, or home directory; use repo-relative paths.`,
      );
    }

    if (/(?:^|[=:,])file:/i.test(tok) || /^-[A-Za-z]+file:/i.test(tok)) {
      throw new Error(`Snapshot argv[${i}] uses forbidden file: URI.`);
    }

    if (i === 0) {
      if (tok.includes("\\") || /^[A-Za-z]:/.test(tok) || tok.startsWith("~")) {
        throw new Error(
          `Snapshot executable "${tok}" must use forward slashes and cannot be a host/home path.`,
        );
      }
      if (tok.includes("/") && !tok.startsWith("./")) {
        throw new Error(
          `Snapshot executable "${tok}" must be a PATH command name (e.g. node, pytest, cargo) or ./repo-relative script.`,
        );
      }
      const exeSegs = tok.split("/");
      if (exeSegs.includes("..")) {
        throw new Error(`Snapshot executable "${tok}" escapes snapshot directory via "..".`);
      }
      continue;
    }

    // Check `..` traversal & host paths even inside `-I../foo` or `--flag=val`
    const valPart =
      tok.startsWith("--") && tok.includes("=")
        ? tok.slice(tok.indexOf("=") + 1)
        : isShortFlagWithAttachedVal
          ? isShortFlagWithAttachedVal[1]
          : tok.startsWith("-")
            ? ""
            : tok;

    if (!valPart) continue;
    if (/^(?:https?|wss?):\/\//i.test(valPart)) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(valPart) && valPart.includes("/")) {
      throw new Error(`Snapshot argv[${i}] ("${tok}") uses unsupported URI scheme in snapshot mode.`);
    }

    if (
      /^[A-Za-z]:/.test(valPart) ||
      valPart.startsWith("/") ||
      valPart.startsWith("\\\\") ||
      valPart === "~" ||
      valPart.startsWith("~/") ||
      valPart.startsWith("~\\")
    ) {
      throw new Error(
        `Snapshot argv[${i}] ("${tok}") uses an absolute, drive, or home path; pass repo-relative paths in snapshot mode (or --mode workspace if unavoidable).`,
      );
    }

    const segs = valPart.replace(/\\/g, "/").split("/");
    if (segs.includes("..")) {
      throw new Error(`Snapshot argv[${i}] ("${tok}") escapes snapshot directory via "..".`);
    }

    if (
      valPart.includes("\\") &&
      candidatePathsSet &&
      candidatePathsSet.has(valPart.replace(/\\/g, "/"))
    ) {
      throw new Error(
        `Snapshot argv[${i}] ("${tok}") uses Windows backslashes for a repo path; use forward slashes ("${valPart.replace(/\\/g, "/")}").`,
      );
    }
  }
  return clean;
}
