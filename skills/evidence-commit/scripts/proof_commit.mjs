#!/usr/bin/env node
/**
 * proof_commit.mjs — Stateless, single-shot tree-bound commit verifier, PR publisher & CI replayer.
 * Zero external dependencies (Node.js >= 20.15 built-ins + Git CLI).
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  applyOverlayFromTree,
  cleanGitEnv,
  decodeCodeQuotePath,
  encodeCodeQuotePath,
  extractFrozenBlobQuote,
  formatCodeQuoteTrailer,
  git,
  inspectAndValidateStagedTree,
  listLsTreeEntries,
  materializeTreeToDir,
  parseCodeQuoteTrailer,
  parseCommitObjectHeaderAndBody,
  resolveQuoteSpecsList,
  resolveRepoContext,
  sha256Hex,
} from "./lib/git_tree.mjs";
import {
  assertValidRouteAndViewport,
  formatUiMediaTrailer,
  isMp4Signature,
  makeSolidPng,
  MAX_MP4_BYTES,
  parseImageDimensions,
  parseUiMediaTrailer,
  storeLocalMediaAsset,
  validateMp4Structure,
  validateVisualMedia,
  writeFileAtomic,
} from "./lib/media.mjs";
import {
  assertNonVacuousPass,
  decodeCapturedLines,
  normalizeLineForComparison,
  parseAuthorCommitMessage,
  parseContributorSpecs,
  parseVerifiedCommitBody,
  pickSignalQuotes,
  renderVerifiedCommitMessage,
  scanPublicTextPrivacy,
} from "./lib/message.mjs";
import {
  buildPrReport,
  GITHUB_MAX_PR_BODY_CHARS,
  isPortraitViewport,
  parseOriginHostAndSlugFromUrl,
  parseRepoTargetInput,
  renderSafePrText,
  runPublishPr,
  safeFenceForText,
  verifyHostedAssetBytes,
} from "./lib/pr_dashboard.mjs";
import {
  classifyCommitObject,
  executeReverifyRange,
  planReverifyRange,
} from "./lib/reverify.mjs";
import {
  assertValidArgvArray,
  formatPosixTokens,
  parsePosixTokens,
  validateSnapshotArgv,
} from "./lib/shell_tokens.mjs";

export {
  buildPrReport,
  classifyCommitObject,
  decodeCodeQuotePath,
  encodeCodeQuotePath,
  executeReverifyRange,
  extractFrozenBlobQuote,
  formatCodeQuoteTrailer,
  formatPosixTokens,
  formatUiMediaTrailer,
  GITHUB_MAX_PR_BODY_CHARS,
  isMp4Signature,
  isPortraitViewport,
  makeSolidPng,
  MAX_MP4_BYTES,
  normalizeLineForComparison,
  parseCodeQuoteTrailer,
  parseCommitObjectHeaderAndBody,
  parseImageDimensions,
  parseOriginHostAndSlugFromUrl,
  parsePosixTokens,
  parseRepoTargetInput,
  parseUiMediaTrailer,
  parseVerifiedCommitBody,
  planReverifyRange,
  renderSafePrText,
  renderVerifiedCommitMessage,
  safeFenceForText,
  sha256Hex,
  validateMp4Structure,
  validateSnapshotArgv,
  validateVisualMedia,
  verifyHostedAssetBytes,
};

function printHelp() {
  process.stdout.write(`Usage:
  node proof_commit.mjs commit -m "<msg>" [options] -- <cmd> [args...]
  node proof_commit.mjs verify -m "<msg>" [options] -- <cmd> [args...]
  node proof_commit.mjs reverify [--base <ref>] [--head <ref>] [--root] [--plan] [--require all|verified-only] [--platform <os>] [--json]
  node proof_commit.mjs publish-pr [--base <branch>] [--repo <[host/]owner/repo>] [--title "<t>"] [--closes <n>] [--draft]

Commit / Verify Options:
  -m, --message <text>         Commit subject (repeat -m for optional body paragraph; omit body when code/test is self-evident)
  -F, --file <path>            Read commit message from file
  --overlay <test-path...>     Mount staged test/probe file(s) onto parent HEAD and prove Before fails (Red -> Green)
  --red-green                  Run <cmd> on parent HEAD without overlay and prove Before fails (exit != 0 -> exit 0)
  --diff-output                Run <cmd> on parent HEAD and prove Before/After output differs when both exit 0
  --before-cmd "'exe' 'arg'"   Optional distinct command for Before phase
  --pick <substr|/re/>         Explicit quote line selector (or --pick-before / --pick-after; --max-lines 1..6)
  --quote <P|T>:<path>#L<a>-<b>|<P|T>:<path>@<unique-match>  Cite exact frozen Git blob lines (repeatable, max 4)
  --ui-after <img|mp4>         Attach PNG/JPEG/WebP or H.264 MP4 proof [--ui-before <p>] [--route <r>] [--viewport <WxH>]
  --mode snapshot|workspace    Default: snapshot (isolated temp checkout of T = git write-tree)
  --planned-by / --implemented-by / --reviewed-by "<model> via <harness>"
`);
}

function parseCliArgs(argv, sub) {
  const flags = {};
  const multi = {
    "implemented-by": [],
    message: [],
    overlay: [],
    "planned-by": [],
    quote: [],
    "reviewed-by": [],
  };
  const multiSet = new Set(Object.keys(multi));
  const boolSet = new Set([
    "allow-custom-origin",
    "allow-partial-commits",
    "allow-private-unverified-assets",
    "diff-output",
    "draft",
    "h",
    "help",
    "json",
    "plan",
    "red-green",
    "root",
    "skip-push-check",
  ]);
  const allowedBySub = {
    commit: new Set([
      "before-cmd",
      "diff-output",
      "file",
      "implemented-by",
      "max-lines",
      "message",
      "mode",
      "overlay",
      "pick",
      "pick-after",
      "pick-before",
      "planned-by",
      "quote",
      "red-green",
      "reviewed-by",
      "route",
      "timeout-ms",
      "ui-after",
      "ui-before",
      "viewport",
    ]),
    "publish-pr": new Set([
      "allow-custom-origin",
      "allow-partial-commits",
      "allow-private-unverified-assets",
      "base",
      "closes",
      "draft",
      "gh-bin",
      "implemented-by",
      "planned-by",
      "repo",
      "reviewed-by",
      "skip-push-check",
      "title",
    ]),
    reverify: new Set(["base", "head", "json", "plan", "platform", "require", "root", "timeout-ms"]),
  };
  const normSub = sub === "verify" ? "commit" : sub === "pr" ? "publish-pr" : sub === "reverify-range" ? "reverify" : sub;
  const allowed = allowedBySub[normSub];

  let cmdArgv = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      cmdArgv = argv.slice(i + 1);
      break;
    }
    if (a === "-h" || a === "--help") {
      printHelp();
      process.exit(0);
    }
    if (a === "-m") {
      if (i + 1 >= argv.length || argv[i + 1] === "--") throw new Error("Missing value for -m.");
      multi.message.push(argv[++i]);
      continue;
    }
    if (a === "-F") {
      if (i + 1 >= argv.length || argv[i + 1] === "--") throw new Error("Missing value for -F.");
      flags.file = argv[++i];
      continue;
    }
    if (!a.startsWith("--")) {
      throw new Error(`Unexpected argument "${a}" (pass "--" before the verification command).`);
    }
    const eq = a.indexOf("=");
    const key = eq === -1 ? a.slice(2) : a.slice(2, eq);
    if (allowed && !allowed.has(key)) {
      throw new Error(`Unknown option "--${key}" for "${sub}". Run with --help for usage.`);
    }
    if (eq !== -1) {
      const val = a.slice(eq + 1);
      if (key === "overlay") {
        for (const p of val.split(",").map((s) => s.trim()).filter(Boolean)) multi.overlay.push(p);
      } else if (multiSet.has(key)) {
        multi[key].push(val);
      } else if (boolSet.has(key)) {
        flags[key] = val !== "false";
      } else {
        flags[key] = val;
      }
      continue;
    }
    if (boolSet.has(key)) {
      flags[key] = true;
    } else if (key === "overlay") {
      const startLen = multi.overlay.length;
      while (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        for (const part of argv[++i].split(",").map((s) => s.trim()).filter(Boolean)) {
          multi.overlay.push(part);
        }
      }
      if (multi.overlay.length === startLen) throw new Error("Missing path(s) after --overlay.");
    } else if (multiSet.has(key)) {
      if (i + 1 >= argv.length || argv[i + 1] === "--") throw new Error(`Missing value for --${key}.`);
      multi[key].push(argv[++i]);
    } else {
      if (i + 1 >= argv.length || argv[i + 1] === "--") throw new Error(`Missing value for --${key}.`);
      flags[key] = argv[++i];
    }
  }
  return { cmdArgv, flags, multi };
}

export function runCommandCapture(argv, cwd, timeoutMs = 300_000) {
  return new Promise((resolve, reject) => {
    let exe = argv[0];
    const args = argv.slice(1);
    if (exe === "node" || exe === "node.exe") {
      exe = process.execPath;
    } else if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(exe)) {
      reject(
        new Error(
          `Direct .cmd/.bat execution ("${exe}") is blocked with shell=false; invoke the interpreter directly (e.g. node <script> or python -m pytest).`,
        ),
      );
      return;
    }

    const isPosix = process.platform !== "win32";
    const startMs = Date.now();
    const child = spawn(exe, args, {
      cwd,
      detached: isPosix,
      env: cleanGitEnv({
        CARGO_TERM_COLOR: "never",
        CI: "true",
        CLICOLOR: "0",
        CLICOLOR_FORCE: "0",
        FORCE_COLOR: "0",
        NO_COLOR: "1",
      }),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const outChunks = [];
    const errChunks = [];
    let timedOut = false;
    child.stdout.on("data", (c) => outChunks.push(c));
    child.stderr.on("data", (c) => errChunks.push(c));

    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32" && child.pid) {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } else if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeoutMs);
    timer.unref();

    let outDone = false;
    let errDone = false;
    let exitInfo = null;
    const finish = () => {
      if (!outDone || !errDone || !exitInfo) return;
      clearTimeout(timer);
      resolve({
        durationMs: Date.now() - startMs,
        exitCode: exitInfo.code,
        signal: exitInfo.signal,
        stderr: Buffer.concat(errChunks),
        stdout: Buffer.concat(outChunks),
        timedOut,
      });
    };
    child.stdout.on("close", () => {
      outDone = true;
      finish();
    });
    child.stderr.on("close", () => {
      errDone = true;
      finish();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (process.platform === "win32" && err?.code === "ENOENT" && /^(?:npm|npx|pnpm|yarn)$/i.test(exe)) {
        reject(
          new Error(
            `spawn ${exe} ENOENT on Windows (shell=false); invoke \`node <script>\` directly (e.g. \`node --test\`).`,
          ),
        );
        return;
      }
      reject(err);
    });
    child.on("close", (code, signal) => {
      exitInfo = { code: code ?? 1, signal: signal ?? null };
      finish();
    });
  });
}

function tokenizeBeforeCmd(rawCmd) {
  const s = String(rawCmd ?? "").trim();
  if (s.startsWith("'")) return parsePosixTokens(s);
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    let tok = "";
    while (i < s.length && !/\s/.test(s[i])) {
      if (s[i] === '"' || s[i] === "'") {
        const q = s[i++];
        const end = s.indexOf(q, i);
        if (end === -1) throw new Error(`Unterminated ${q} quote in --before-cmd.`);
        tok += s.slice(i, end);
        i = end + 1;
      } else {
        tok += s[i++];
      }
    }
    tokens.push(tok);
  }
  return assertValidArgvArray(tokens, "before-cmd");
}

function formatFailureTail(stdoutBuf, stderrBuf) {
  const combined = `${stdoutBuf.toString("utf8")}\n${stderrBuf.toString("utf8")}`
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter(
      (l) =>
        l.trim().length > 0 &&
        !/^\s+at\s+\S/.test(l) &&
        !/^(?:#|ℹ|i)\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/i.test(l.trim()),
    )
    .slice(0, 12);
  return combined.length > 0 ? `\n--- failure summary ---\n${combined.join("\n")}` : "";
}

async function buildVerifiedCommit({ commitToGit, rawArgv }) {
  const { cmdArgv, flags, multi } = parseCliArgs(rawArgv, commitToGit ? "commit" : "verify");
  if (!cmdArgv || cmdArgv.length === 0) {
    throw new Error('Missing verification command after "--" (e.g. `-- node --test tests/foo.test.mjs`).');
  }
  if (flags.file && multi.message.length > 0) {
    throw new Error("Cannot combine `-m` and `-F`.");
  }
  if (flags["red-green"] && flags["diff-output"]) {
    throw new Error("Cannot combine `--red-green` and `--diff-output`.");
  }
  const msgParagraphs = flags.file
    ? [fs.readFileSync(flags.file, "utf8")]
    : multi.message;
  const { authorBody, subject } = parseAuthorCommitMessage(msgParagraphs);

  const mode = flags.mode || "snapshot";
  if (mode !== "snapshot" && mode !== "workspace") {
    throw new Error(`Invalid --mode "${mode}" (expected snapshot or workspace).`);
  }
  const timeoutMs = flags["timeout-ms"] ? Number(flags["timeout-ms"]) : 300_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 3_600_000) {
    throw new Error("Invalid --timeout-ms (expected 500..3600000).");
  }
  const maxLines = flags["max-lines"] ? Number(flags["max-lines"]) : 3;
  if (!Number.isInteger(maxLines) || maxLines < 1 || maxLines > 6) {
    throw new Error("Invalid --max-lines (expected 1..6).");
  }

  const { commonDir, gitDir, parentOid, repoRoot } = resolveRepoContext();
  const { treeOid } = inspectAndValidateStagedTree(repoRoot, parentOid, gitDir);
  const candSet = new Set(listLsTreeEntries(repoRoot, treeOid).map((e) => e.path));

  const cleanAfterArgv =
    mode === "snapshot"
      ? validateSnapshotArgv(cmdArgv, {
          candidatePathsSet: candSet,
          homeDir: os.homedir(),
          repoRoot,
          tmpDir: os.tmpdir(),
        })
      : assertValidArgvArray(cmdArgv, "argv");

  const runBefore =
    multi.overlay.length > 0 ||
    Boolean(flags["red-green"]) ||
    Boolean(flags["diff-output"]) ||
    Boolean(flags["before-cmd"]);

  if (runBefore && !parentOid) {
    throw new Error("Cannot run Before baseline (`--overlay` / `--red-green` / `--diff-output`) on an unborn root repository with no HEAD.");
  }
  if (mode === "workspace" && multi.overlay.length > 0) {
    throw new Error("`--overlay` requires `--mode snapshot` so parent HEAD + test overlay never mutates your working tree.");
  }

  const cleanBeforeArgv = flags["before-cmd"]
    ? mode === "snapshot"
      ? validateSnapshotArgv(tokenizeBeforeCmd(flags["before-cmd"]), {
          candidatePathsSet: candSet,
          homeDir: os.homedir(),
          repoRoot,
          tmpDir: os.tmpdir(),
        })
      : tokenizeBeforeCmd(flags["before-cmd"])
    : cleanAfterArgv;

  const codeQuotes = resolveQuoteSpecsList(multi.quote, {
    parentOid,
    repoRoot,
    scanPrivacyFn: scanPublicTextPrivacy,
    treeOid,
  });

  let uiMedia = null;
  if (flags["ui-before"] && !flags["ui-after"]) {
    throw new Error("`--ui-before` requires `--ui-after`.");
  }
  if (flags["ui-after"]) {
    const afterBytes = fs.readFileSync(flags["ui-after"]);
    const afterMeta = validateVisualMedia(afterBytes, flags["ui-after"]);
    let beforeMeta = null;
    let beforeBytes = null;
    if (flags["ui-before"]) {
      beforeBytes = fs.readFileSync(flags["ui-before"]);
      beforeMeta = validateVisualMedia(beforeBytes, flags["ui-before"]);
      if (beforeMeta.kind !== afterMeta.kind) {
        throw new Error("`--ui-before` and `--ui-after` must both be images or both be MP4 videos.");
      }
    }
    const rawViewport = flags.viewport || `${afterMeta.width}x${afterMeta.height}`;
    const rawRoute = flags.route || "/";
    const { route, viewport } = assertValidRouteAndViewport(rawRoute, rawViewport);
    scanPublicTextPrivacy(route, "ui_route");

    if (commitToGit) {
      storeLocalMediaAsset(commonDir, afterBytes, afterMeta.ext, afterMeta.sha256);
      if (beforeMeta && beforeBytes) {
        storeLocalMediaAsset(commonDir, beforeBytes, beforeMeta.ext, beforeMeta.sha256);
      }
    }
    uiMedia = { after: afterMeta, before: beforeMeta, route, viewport };
  }

  const contributors = {
    implementation: parseContributorSpecs(multi["implemented-by"], "--implemented-by"),
    planning: parseContributorSpecs(multi["planned-by"], "--planned-by"),
    review: parseContributorSpecs(multi["reviewed-by"], "--reviewed-by"),
  };

  let overlayPaths = [];
  let beforeRawLines = null;
  let beforeExitCode = null;

  if (runBefore) {
    if (mode === "snapshot") {
      const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), "evc-base-"));
      try {
        const baseDir = path.join(tmpB, "checkout");
        materializeTreeToDir(repoRoot, parentOid, baseDir, "Parent HEAD");
        if (multi.overlay.length > 0) {
          overlayPaths = applyOverlayFromTree(repoRoot, parentOid, treeOid, multi.overlay, baseDir);
        }
        const bRes = await runCommandCapture(cleanBeforeArgv, baseDir, timeoutMs);
        if (bRes.timedOut || bRes.signal !== null) {
          throw new Error(`Before command timed out or was killed by signal (${bRes.signal || "timeout"}).`);
        }
        beforeExitCode = bRes.exitCode;
        beforeRawLines = decodeCapturedLines(bRes.stdout, bRes.stderr, "Before", {
          scrubDirs: [baseDir, tmpB],
        });
      } finally {
        fs.rmSync(tmpB, { recursive: true, force: true });
      }
    } else {
      const bRes = await runCommandCapture(cleanBeforeArgv, repoRoot, timeoutMs);
      if (bRes.timedOut || bRes.signal !== null) {
        throw new Error("Before command timed out or was killed by signal.");
      }
      beforeExitCode = bRes.exitCode;
      beforeRawLines = decodeCapturedLines(bRes.stdout, bRes.stderr, "Before");
    }

    const expectRed = !flags["diff-output"];
    if (expectRed && beforeExitCode === 0) {
      throw new Error(
        `RED_GREEN_FAILED: Before probe exited 0 on parent HEAD (${parentOid.slice(0, 8)}); bugfix test must fail before your change (or pass --diff-output / omit --overlay when behavior did not fail).`,
      );
    }
    if (flags["diff-output"] && beforeExitCode !== 0) {
      throw new Error(`--diff-output expected Before exit 0 on parent HEAD, got exit ${beforeExitCode}.`);
    }
  }

  let afterRawLines = null;
  if (mode === "snapshot") {
    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), "evc-snap-"));
    try {
      const snapDir = path.join(tmpA, "checkout");
      materializeTreeToDir(repoRoot, treeOid, snapDir, "Staged tree T");
      const aRes = await runCommandCapture(cleanAfterArgv, snapDir, timeoutMs);
      if (aRes.timedOut || aRes.signal !== null || aRes.exitCode !== 0) {
        throw new Error(
          `AFTER_FAILED: Staged tree T (${treeOid.slice(0, 8)}) failed verification in clean snapshot (exit ${aRes.exitCode}, timedOut=${aRes.timedOut}). Check for unstaged edits (\`git status\`).${formatFailureTail(aRes.stdout, aRes.stderr)}`,
        );
      }
      afterRawLines = decodeCapturedLines(aRes.stdout, aRes.stderr, "After", {
        scrubDirs: [snapDir, tmpA],
      });
    } finally {
      fs.rmSync(tmpA, { recursive: true, force: true });
    }
  } else {
    const aRes = await runCommandCapture(cleanAfterArgv, repoRoot, timeoutMs);
    if (aRes.timedOut || aRes.signal !== null || aRes.exitCode !== 0) {
      throw new Error(
        `AFTER_FAILED: Verification failed in workspace mode (exit ${aRes.exitCode}).${formatFailureTail(aRes.stdout, aRes.stderr)}`,
      );
    }
    afterRawLines = decodeCapturedLines(aRes.stdout, aRes.stderr, "After");
  }

  let beforeRecord = null;
  if (runBefore) {
    const bQuotes = pickSignalQuotes(
      beforeRawLines,
      afterRawLines,
      flags["pick-before"] || flags.pick || null,
      maxLines,
    );
    beforeRecord = { argv: cleanBeforeArgv, exit_code: beforeExitCode, quotes: bQuotes };
  }

  const aQuotes = pickSignalQuotes(
    afterRawLines,
    beforeRawLines,
    flags["pick-after"] || flags.pick || null,
    maxLines,
  );
  assertNonVacuousPass(afterRawLines, aQuotes, "After");

  if (beforeRecord && beforeRecord.exit_code === 0) {
    const beforeAllNorm = new Set(beforeRawLines.map((l) => normalizeLineForComparison(l.text)));
    const afterAllNorm = new Set(afterRawLines.map((l) => normalizeLineForComparison(l.text)));
    const bSelectedNorm = beforeRecord.quotes.map(normalizeLineForComparison);
    const aSelectedNorm = aQuotes.map(normalizeLineForComparison);
    const differsInFullOutput =
      bSelectedNorm.some((x) => !afterAllNorm.has(x)) ||
      aSelectedNorm.some((x) => !beforeAllNorm.has(x));
    if (!differsInFullOutput) {
      throw new Error(
        "DIFF_OUTPUT_UNCHANGED: Before (exit 0) and After (exit 0) selected quote lines did not differ across full stream output.",
      );
    }
  }

  const commitMessage = renderVerifiedCommitMessage({
    after: { argv: cleanAfterArgv, exit_code: 0, quotes: aQuotes },
    authorBody,
    before: beforeRecord,
    codeQuotes,
    contributors,
    mode,
    overlayPaths,
    platform: process.platform,
    subject,
    uiMedia,
  });

  parseVerifiedCommitBody(commitMessage);

  if (!commitToGit) {
    process.stdout.write(`VERIFY_OK tree=${treeOid}\n---\n${commitMessage}`);
    return;
  }

  const preHeadRes = git(repoRoot, ["rev-parse", "--verify", "HEAD"], { allowFail: true });
  const preParent = preHeadRes.status === 0 ? preHeadRes.stdout.trim() : null;
  const preTree = git(repoRoot, ["write-tree"]).stdout.trim();
  if (preParent !== parentOid || preTree !== treeOid) {
    throw new Error("Staged index or HEAD mutated during verification; aborting commit safely.");
  }

  const tmpMsgDir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-msg-"));
  try {
    const msgFile = path.join(tmpMsgDir, "COMMIT_EDITMSG");
    fs.writeFileSync(msgFile, commitMessage, "utf8");
    git(repoRoot, ["commit", "--cleanup=verbatim", "-F", msgFile]);
  } finally {
    fs.rmSync(tmpMsgDir, { recursive: true, force: true });
  }

  const commitOid = git(repoRoot, ["rev-parse", "HEAD"]).stdout.trim();
  const rawObj = git(repoRoot, ["cat-file", "commit", commitOid]).stdout;
  const { actualParent, actualTree, bodyBlock, parentCount } = parseCommitObjectHeaderAndBody(rawObj);
  if (parentCount > 1 || actualTree !== treeOid || actualParent !== parentOid || bodyBlock !== commitMessage) {
    throw new Error(
      `POST_COMMIT_DRIFT: commit ${commitOid.slice(0, 12)} was mutated by a Git hook (expected tree ${treeOid.slice(0, 12)}). Run \`git reset --soft HEAD~1\`.`,
    );
  }

  process.stdout.write(`COMMIT_VERIFIED commit=${commitOid} tree=${actualTree}\n`);
}

async function cmdReverify(rawArgv) {
  const { flags } = parseCliArgs(rawArgv, "reverify");
  const { repoRoot } = resolveRepoContext();
  const baseRef = flags.base || "main";
  const headRef = flags.head || "HEAD";
  const includeRoot = Boolean(flags.root);
  const requireMode = flags.require || (flags.plan ? "verified-only" : "all");
  if (requireMode !== "all" && requireMode !== "verified-only") {
    throw new Error(`Invalid --require "${requireMode}" (expected all or verified-only).`);
  }

  if (flags.plan) {
    const plan = planReverifyRange({ baseRef, headRef, includeRoot, repoRoot, requireMode });
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    if (plan.has_blocking_errors) process.exitCode = 1;
    return;
  }

  const timeoutMs = flags["timeout-ms"] ? Number(flags["timeout-ms"]) : 180_000;
  const summary = await executeReverifyRange({
    baseRef,
    filterPlatform: flags.platform || null,
    headRef,
    includeRoot,
    repoRoot,
    requireMode,
    runCommandFn: runCommandCapture,
    timeoutMs,
  });

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    for (const r of summary.results) {
      const suffix = r.reason ? ` — ${r.reason}` : "";
      process.stdout.write(`[${r.status}] ${r.oid.slice(0, 8)} ${r.subject}${suffix}\n`);
    }
    process.stdout.write(
      `REVERIFY_${summary.passed ? "OK" : "FAILED"} replayed=${summary.replayed_ok_commits}/${summary.evaluated_commits} total=${summary.total_commits}\n`,
    );
  }
  if (!summary.passed) process.exitCode = 1;
}

async function cmdPublishPr(rawArgv) {
  const { flags, multi } = parseCliArgs(rawArgv, "publish-pr");
  const { commonDir, repoRoot } = resolveRepoContext();
  const res = await runPublishPr({ commonDir, flags, multi, repoRoot });
  if (res.missingCount > 0 || res.verifiedCount === 0) {
    process.stdout.write(
      `PUBLISH_PR_PARTIAL_GAPS number=${res.number} url=${res.url} verified=${res.verifiedCount}/${res.verifiedCount + res.missingCount}\n`,
    );
    process.exitCode = 4;
    return;
  }
  process.stdout.write(
    `PUBLISH_PR_VERIFIED number=${res.number} url=${res.url} head=${res.headOid} ui_attachments=${res.uiCount}\n`,
  );
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  if (!sub || sub === "-h" || sub === "--help") {
    printHelp();
    return;
  }
  if (sub === "commit") await buildVerifiedCommit({ commitToGit: true, rawArgv: rest });
  else if (sub === "verify") await buildVerifiedCommit({ commitToGit: false, rawArgv: rest });
  else if (sub === "reverify" || sub === "reverify-range") await cmdReverify(rest);
  else if (sub === "publish-pr" || sub === "pr") await cmdPublishPr(rest);
  else {
    process.stderr.write(`Unknown subcommand "${sub}". Run with --help for usage.\n`);
    process.exitCode = 2;
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exit(1);
  });
}
