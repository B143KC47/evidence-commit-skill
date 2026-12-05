/**
 * git_tree.mjs — Deterministic Git object, isolated snapshot checkout, overlay, and frozen blob quote primitives.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const FORBIDDEN_STAGE_PATTERNS = [
  /(^|\/)\.env(\.(?!example$|sample$|template$).+)?$/i,
  /\.(pem|key|p12|pfx)$/i,
  /(^|\/)id_(rsa|ed25519|ecdsa|dsa)$/i,
];

const FORBIDDEN_QUOTE_CTRL_RE =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\r\u00ad\u034f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/u;

const MAX_BLOB_BYTES = 8 * 1024 * 1024;
const MAX_QUOTES_PER_COMMIT = 4;
const MAX_LINES_PER_QUOTE = 12;
const MAX_BYTES_PER_QUOTE = 2048;

export function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function cleanGitEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if ((k.startsWith("GIT_") && k !== "GIT_EXEC_PATH") || k.startsWith("NODE_TEST_")) {
      delete env[k];
    }
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    ...extra,
  };
}

export function git(
  cwd,
  args,
  { allowFail = false, encoding = "utf8", envExtra = {}, input = undefined } = {},
) {
  const res = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd,
    encoding,
    env: cleanGitEnv(envExtra),
    input,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error) throw res.error;
  if (!allowFail && res.status !== 0) {
    const errText = Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : res.stderr || "";
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${errText.trim()}`);
  }
  return res;
}

export function resolveEmptyTreeOid(repoRoot) {
  return git(repoRoot, ["hash-object", "-t", "tree", "--stdin"], { input: "" }).stdout.trim();
}

export function resolveRepoContext(cwd = process.cwd()) {
  const rootRes = git(cwd, ["rev-parse", "--show-toplevel"], { allowFail: true });
  if (rootRes.status !== 0) {
    throw new Error("Not inside a Git working tree.");
  }
  const repoRoot = rootRes.stdout.trim();
  const gitDir = path.resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-dir"]).stdout.trim());
  const commonDir = path.resolve(
    repoRoot,
    git(repoRoot, ["rev-parse", "--git-common-dir"]).stdout.trim(),
  );
  const headRes = git(repoRoot, ["rev-parse", "--verify", "HEAD"], { allowFail: true });
  const parentOid = headRes.status === 0 ? headRes.stdout.trim() : null;
  return { commonDir, gitDir, parentOid, repoRoot };
}

export function normalizeRepoRelPath(rawPath) {
  const s = String(rawPath ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!s || s.startsWith("/") || /^[A-Za-z]:/.test(s) || s.includes("\0")) {
    throw new Error(`Invalid repository-relative path "${rawPath}".`);
  }
  const parts = s.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new Error(`Invalid path segment in "${rawPath}".`);
  }
  return parts.join("/");
}

export function listLsTreeEntries(repoRoot, treeish) {
  const out = git(repoRoot, ["--literal-pathspecs", "ls-tree", "-r", "-z", treeish]).stdout;
  if (!out) return [];
  return out
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const tabIdx = entry.indexOf("\t");
      const meta = entry.slice(0, tabIdx).trim().split(/\s+/);
      return {
        mode: meta[0],
        oid: meta[2],
        path: entry.slice(tabIdx + 1),
        type: meta[1],
      };
    });
}

export function assertSnapshotSafeTree(repoRoot, treeish, label = "Tree") {
  const entries = listLsTreeEntries(repoRoot, treeish);
  for (const e of entries) {
    if (e.mode === "120000" || e.mode === "160000" || e.type !== "blob") {
      throw new Error(
        `${label} contains symlink or submodule "${e.path}" (mode ${e.mode}), unsupported in isolated snapshot checkout.`,
      );
    }
  }
  return entries;
}

export function inspectAndValidateStagedTree(repoRoot, parentOid, gitDir = null) {
  if (gitDir && fs.existsSync(path.join(gitDir, "MERGE_HEAD"))) {
    throw new Error(
      "Merge in progress (`MERGE_HEAD` exists); evidence-commit creates single-parent atomic commits only.",
    );
  }

  const unmerged = git(repoRoot, ["ls-files", "-u"]).stdout.trim();
  if (unmerged) {
    throw new Error("Index contains unmerged conflict entries; resolve conflicts before committing.");
  }

  const lsTags = git(repoRoot, ["ls-files", "-v", "-z"]).stdout;
  for (const item of lsTags.split("\0")) {
    if (!item) continue;
    const tag = item[0];
    if (tag === "h" || tag === "S") {
      throw new Error(
        `Hidden index flag (${tag === "h" ? "assume-unchanged" : "skip-worktree"}) on "${item.slice(2)}" risks staged-tree drift.`,
      );
    }
  }

  const allDiffArgs = parentOid
    ? ["diff-index", "--cached", "--name-only", "-z", parentOid]
    : ["ls-files", "--cached", "-z"];
  const stagedPaths = git(repoRoot, allDiffArgs)
    .stdout.split("\0")
    .filter(Boolean);

  if (stagedPaths.length === 0) {
    throw new Error(
      "Nothing staged to commit (`git diff --cached` is empty). Stage files with `git add` first.",
    );
  }

  // Only check non-deleted paths so `git rm --cached .env` is permitted to clean up mistakes!
  const nonDeletedPaths = parentOid
    ? git(repoRoot, ["diff-index", "--cached", "--diff-filter=d", "--name-only", "-z", parentOid])
        .stdout.split("\0")
        .filter(Boolean)
    : stagedPaths;

  for (const rel of nonDeletedPaths) {
    for (const pat of FORBIDDEN_STAGE_PATTERNS) {
      if (pat.test(rel)) {
        throw new Error(
          `Blocked sensitive file "${rel}" in staged index (.env/private key). Unstage with \`git restore --staged "${rel}"\`.`,
        );
      }
    }
  }

  const treeOid = git(repoRoot, ["write-tree"]).stdout.trim();
  return { stagedPaths, treeOid };
}

export function materializeTreeToDir(repoRoot, treeish, destDir, label = "Snapshot") {
  assertSnapshotSafeTree(repoRoot, treeish, label);
  fs.mkdirSync(destDir, { recursive: true });
  const tmpIdxDir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-idx-"));
  const tmpIndex = path.join(tmpIdxDir, "index");
  try {
    git(repoRoot, ["read-tree", treeish], { envExtra: { GIT_INDEX_FILE: tmpIndex } });
    const prefix = destDir.endsWith(path.sep) ? destDir : `${destDir}${path.sep}`;
    git(repoRoot, ["-c", "core.autocrlf=false", "checkout-index", "--all", `--prefix=${prefix}`], {
      envExtra: { GIT_INDEX_FILE: tmpIndex },
    });
  } finally {
    fs.rmSync(tmpIdxDir, { recursive: true, force: true });
  }
}

export function isTestOrFixturePath(relPath) {
  return (
    /(^|\/)(tests?|__tests__|specs?|probes?|fixtures?|benches)\//i.test(relPath) ||
    /(^|\/)test_[^/]+\.[a-z0-9]+$/i.test(relPath) ||
    /_(?:test|spec)\.[a-z0-9]+$/i.test(relPath) ||
    /\.(?:test|spec|probe)\.[a-z0-9]+$/i.test(relPath)
  );
}

export function applyOverlayFromTree(repoRoot, parentOid, candidateTreeOid, overlayPaths, baselineDir) {
  const caseFold = process.platform === "win32" || process.platform === "darwin";
  const keyOf = (p) => (caseFold ? p.toLowerCase() : p);

  const parentEntries = listLsTreeEntries(repoRoot, parentOid);
  const parentFiles = new Map(parentEntries.map((e) => [keyOf(e.path), e]));
  const parentDirs = new Set();
  for (const e of parentEntries) {
    const parts = e.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      parentDirs.add(keyOf(parts.slice(0, i).join("/")));
    }
  }
  const candMap = new Map(listLsTreeEntries(repoRoot, candidateTreeOid).map((e) => [e.path, e]));
  const tmpIdxDir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-ovl-"));
  const tmpIndex = path.join(tmpIdxDir, "index");

  try {
    const normalizedList = [];
    for (const raw of overlayPaths) {
      const rel = normalizeRepoRelPath(raw);
      if (!isTestOrFixturePath(rel)) {
        throw new Error(
          `Overlay path "${rel}" is not a test/spec/probe/fixture file; --overlay may only mount test files onto parent HEAD.`,
        );
      }
      if (parentDirs.has(keyOf(rel))) {
        throw new Error(`Overlay path "${rel}" collides with a directory in parent HEAD.`);
      }
      const segs = rel.split("/");
      for (let i = 1; i < segs.length; i++) {
        const anc = segs.slice(0, i).join("/");
        if (parentFiles.has(keyOf(anc))) {
          throw new Error(`Overlay path "${rel}" traverses file "${anc}" in parent HEAD.`);
        }
      }
      const cand = candMap.get(rel);
      if (!cand || cand.type !== "blob" || (cand.mode !== "100644" && cand.mode !== "100755")) {
        throw new Error(`Overlay path "${rel}" is not a regular file in staged tree T.`);
      }
      git(repoRoot, ["update-index", "--add", "--cacheinfo", `${cand.mode},${cand.oid},${cand.path}`], {
        envExtra: { GIT_INDEX_FILE: tmpIndex },
      });
      const prefix = baselineDir.endsWith(path.sep) ? baselineDir : `${baselineDir}${path.sep}`;
      git(
        repoRoot,
        ["-c", "core.autocrlf=false", "checkout-index", "--force", `--prefix=${prefix}`, "--", cand.path],
        { envExtra: { GIT_INDEX_FILE: tmpIndex } },
      );
      normalizedList.push(rel);
    }
    return [...new Set(normalizedList)].sort();
  } finally {
    fs.rmSync(tmpIdxDir, { recursive: true, force: true });
  }
}

export function encodeCodeQuotePath(relPath) {
  return normalizeRepoRelPath(relPath)
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function decodeCodeQuotePath(encoded) {
  const decoded = String(encoded ?? "")
    .split("/")
    .map((seg) => decodeURIComponent(seg))
    .join("/");
  return normalizeRepoRelPath(decoded);
}

export function formatCodeQuoteTrailer(q) {
  return `Code-Quote: ${q.ref}:${encodeCodeQuotePath(q.path)}#L${q.start_line}-L${q.end_line}`;
}

export function parseCodeQuoteTrailer(rawValue) {
  const m = /^(P|T):([^\s#]+)#L([1-9]\d*)-L([1-9]\d*)$/.exec(String(rawValue ?? "").trim());
  if (!m) {
    throw new Error(`Invalid Code-Quote trailer: "${rawValue}".`);
  }
  const ref = m[1];
  const relPath = decodeCodeQuotePath(m[2]);
  const startLine = Number(m[3]);
  const endLine = Number(m[4]);
  if (endLine < startLine || endLine - startLine + 1 > MAX_LINES_PER_QUOTE) {
    throw new Error(`Invalid Code-Quote line range L${startLine}-L${endLine}.`);
  }
  return { end_line: endLine, path: relPath, ref, start_line: startLine };
}

export function extractFrozenBlobQuote({
  endLine = null,
  frozenOid,
  matchNeedle = null,
  rawPath,
  ref,
  repoRoot,
  scanPrivacyFn,
  startLine = null,
}) {
  if (!frozenOid) {
    throw new Error(`Cannot resolve Code-Quote "${ref}:${rawPath}" because ${ref} is unborn/null.`);
  }
  const relPath = normalizeRepoRelPath(rawPath);
  for (const pat of FORBIDDEN_STAGE_PATTERNS) {
    if (pat.test(relPath)) {
      throw new Error(`Code-Quote blocked on sensitive file pattern "${relPath}".`);
    }
  }
  const lsOut = git(repoRoot, ["--literal-pathspecs", "ls-tree", "-z", frozenOid, "--", relPath]).stdout;
  const firstEntry = lsOut.split("\0").filter(Boolean)[0];
  if (!firstEntry) {
    throw new Error(`Code-Quote path "${relPath}" does not exist in ${ref} (${frozenOid.slice(0, 8)}).`);
  }
  const tabIdx = firstEntry.indexOf("\t");
  const [mode, type, blobOid] = firstEntry.slice(0, tabIdx).trim().split(/\s+/);
  if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
    throw new Error(`Code-Quote path "${relPath}" is not a regular file (mode ${mode}).`);
  }

  const sizeBytes = Number(git(repoRoot, ["cat-file", "-s", blobOid]).stdout.trim());
  if (sizeBytes > MAX_BLOB_BYTES) {
    throw new Error(`Code-Quote blob "${relPath}" exceeds 8 MiB limit.`);
  }
  const rawBuf = git(repoRoot, ["cat-file", "blob", blobOid], { encoding: "buffer" }).stdout;
  if (rawBuf.includes(0x00)) {
    throw new Error(`Code-Quote file "${relPath}" appears to be binary (contains NUL byte).`);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(rawBuf);
  const cleanLines = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n$/, "")
    .split("\n");

  let sLine = startLine;
  let eLine = endLine;
  if (matchNeedle !== null) {
    if (!matchNeedle) throw new Error("Code-Quote @match substring cannot be empty.");
    const hits = [];
    for (let idx = 0; idx < cleanLines.length; idx++) {
      if (cleanLines[idx].includes(matchNeedle)) hits.push(idx + 1);
    }
    if (hits.length === 0) {
      throw new Error(`QUOTE_MATCH_NOT_FOUND: "${matchNeedle}" not found in ${ref}:${relPath}.`);
    }
    if (hits.length > 1) {
      throw new Error(
        `AMBIGUOUS_QUOTE_MATCH: "${matchNeedle}" matched ${hits.length} lines in ${ref}:${relPath} (${hits.slice(0, 6).map((n) => `L${n}`).join(", ")}); specify a more unique @match or #Lstart-Lend.`,
      );
    }
    sLine = Math.max(1, hits[0] - 2);
    eLine = Math.min(cleanLines.length, hits[0] + 2);
  }

  if (!Number.isInteger(sLine) || !Number.isInteger(eLine) || sLine < 1 || eLine < sLine || eLine > cleanLines.length) {
    throw new Error(
      `Code-Quote range L${sLine}-L${eLine} out of bounds for ${ref}:${relPath} (${cleanLines.length} lines).`,
    );
  }
  if (eLine - sLine + 1 > MAX_LINES_PER_QUOTE) {
    throw new Error(`Code-Quote range L${sLine}-L${eLine} exceeds ${MAX_LINES_PER_QUOTE} lines max.`);
  }

  const slicedText = cleanLines.slice(sLine - 1, eLine).join("\n");
  if (FORBIDDEN_QUOTE_CTRL_RE.test(slicedText)) {
    throw new Error(`Code-Quote in "${relPath}" contains control or Unicode bidi characters.`);
  }
  const sliceBuf = Buffer.from(slicedText, "utf8");
  if (sliceBuf.length > MAX_BYTES_PER_QUOTE) {
    throw new Error(`Code-Quote exceeds ${MAX_BYTES_PER_QUOTE} bytes max.`);
  }
  if (scanPrivacyFn) {
    scanPrivacyFn(slicedText, `code_quote(${ref}:${relPath})`);
  }

  const q = {
    blob_oid: blobOid,
    display_text: slicedText,
    end_line: eLine,
    path: relPath,
    ref,
    sha256: sha256Hex(sliceBuf),
    start_line: sLine,
  };
  return { ...q, trailer: formatCodeQuoteTrailer(q) };
}

export function resolveQuoteSpecsList(specs, { parentOid, repoRoot, scanPrivacyFn, treeOid }) {
  if (!specs || specs.length === 0) return [];
  if (specs.length > MAX_QUOTES_PER_COMMIT) {
    throw new Error(`Too many --quote items (${specs.length} > ${MAX_QUOTES_PER_COMMIT}).`);
  }
  const seen = new Set();
  const out = [];
  for (const raw of specs) {
    const str = String(raw ?? "").trim();
    const rangeM = /^(P|T):(.+)#L([1-9]\d*)(?:-L?([1-9]\d*))?$/.exec(str);
    const matchM = !rangeM ? /^(P|T):([^@]+?)@(.+)$/.exec(str) : null;
    if (!rangeM && !matchM) {
      throw new Error(
        `Invalid --quote "${str}": expected "<P|T>:<path>#L<start>-L<end>" or "<P|T>:<path>@<unique-code-substring>".`,
      );
    }
    const ref = (rangeM || matchM)[1];
    const frozenOid = ref === "P" ? parentOid : treeOid;
    const resolved = rangeM
      ? extractFrozenBlobQuote({
          endLine: Number(rangeM[4] || rangeM[3]),
          frozenOid,
          rawPath: rangeM[2],
          ref,
          repoRoot,
          scanPrivacyFn,
          startLine: Number(rangeM[3]),
        })
      : extractFrozenBlobQuote({
          frozenOid,
          matchNeedle: matchM[3],
          rawPath: matchM[2],
          ref,
          repoRoot,
          scanPrivacyFn,
        });
    const key = `${resolved.ref}:${resolved.path}:${resolved.start_line}:${resolved.end_line}`;
    if (seen.has(key)) {
      throw new Error(`Duplicate --quote range "${key}".`);
    }
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

export function guessCodeFenceLang(filePath) {
  const ext = path.posix.extname(String(filePath || "")).toLowerCase();
  const map = {
    ".c": "c",
    ".cpp": "cpp",
    ".css": "css",
    ".go": "go",
    ".html": "html",
    ".js": "js",
    ".json": "json",
    ".jsx": "jsx",
    ".lean": "lean",
    ".mjs": "js",
    ".py": "python",
    ".rs": "rust",
    ".sh": "bash",
    ".sql": "sql",
    ".ts": "ts",
    ".tsx": "tsx",
    ".vue": "vue",
    ".yaml": "yaml",
    ".yml": "yaml",
  };
  return map[ext] || "";
}

export function parseCommitObjectHeaderAndBody(rawCommitObj) {
  const headerEnd = rawCommitObj.indexOf("\n\n");
  const headerBlock = headerEnd >= 0 ? rawCommitObj.slice(0, headerEnd) : rawCommitObj;
  const bodyBlock = headerEnd >= 0 ? rawCommitObj.slice(headerEnd + 2) : "";
  const treeMatch = /^tree ([0-9a-f]{40,64})$/m.exec(headerBlock);
  const parentMatches = [...headerBlock.matchAll(/^parent ([0-9a-f]{40,64})$/gm)].map((m) => m[1]);
  return {
    actualParent: parentMatches.length === 0 ? null : parentMatches[0],
    actualTree: treeMatch ? treeMatch[1] : null,
    bodyBlock,
    parentCount: parentMatches.length,
  };
}
