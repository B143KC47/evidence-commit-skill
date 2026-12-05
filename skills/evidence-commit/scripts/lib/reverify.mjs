/**
 * reverify.mjs — Stateless clean-room per-commit replay engine & OS matrix planner.
 * Operates 100% from Git commit objects with zero `.git/proof-commit/` dependency.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyOverlayFromTree,
  extractFrozenBlobQuote,
  git,
  listLsTreeEntries,
  materializeTreeToDir,
  parseCommitObjectHeaderAndBody,
} from "./git_tree.mjs";
import {
  ALLOWED_PLATFORMS,
  normalizeLineForComparison,
  parseVerifiedCommitBody,
  scanPublicTextPrivacy,
} from "./message.mjs";
import { validateSnapshotArgv } from "./shell_tokens.mjs";

const PLATFORM_TO_GITHUB_OS = {
  darwin: "macos-latest",
  linux: "ubuntu-latest",
  win32: "windows-latest",
};

const ZERO_TESTS_RE =
  /^(?:#|ℹ|i)\s*(?:pass|tests)\s+0$|\b0\s+pass(?:ed|ing)\b|\bran\s+0\s+tests\b|\bno\s+tests?\s+(?:files?\s+)?found\b|\[no\s+tests?\s+(?:files|to\s+run)\]|\bcollected\s+0\s+items\b/im;

function collectNormalizedLines(stdoutBuf, stderrBuf, scrubDir = "") {
  let combined = `${stdoutBuf.toString("utf8")}\n${stderrBuf.toString("utf8")}`
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\t/g, "    ");
  if (scrubDir) {
    combined = combined.replaceAll(scrubDir, ".").replaceAll(scrubDir.replace(/\\/g, "/"), ".");
  }
  const normSet = new Set();
  for (const line of combined.replace(/\r\n/g, "\n").split("\n")) {
    if (!line.trim()) continue;
    normSet.add(normalizeLineForComparison(line));
  }
  return { combined, normSet };
}

export function classifyCommitObject(rawCommitObj) {
  const { actualParent, actualTree, bodyBlock, parentCount } =
    parseCommitObjectHeaderAndBody(rawCommitObj);
  const subject = (bodyBlock.split(/\r?\n/)[0] || "").trim();

  if (parentCount > 1) {
    return {
      actualParent,
      actualTree,
      reason: "Merge commit is not atomic.",
      status: "merge_commit_not_atomic",
      subject,
    };
  }

  const hasVerifiedHeader = /(?:^|\n\n)Verified \([^)]+\):\n/.test(bodyBlock);
  if (!hasVerifiedHeader) {
    if (/^Evidence-ID:\s*sha256:[0-9a-f]{64}\s*$/m.test(bodyBlock)) {
      return {
        actualParent,
        actualTree,
        reason: "Historical v1-v3 Evidence-ID commit has no stateless Verified replay block.",
        status: "legacy_schema_not_replayable",
        subject,
      };
    }
    return {
      actualParent,
      actualTree,
      reason: "Commit carries no Verified receipt.",
      status: "no_evidence",
      subject,
    };
  }

  let parsed;
  try {
    parsed = parseVerifiedCommitBody(bodyBlock);
  } catch (err) {
    return {
      actualParent,
      actualTree,
      reason: err.message,
      status: "unparseable_verified_block",
      subject,
    };
  }

  if (parsed.mode !== "snapshot") {
    return {
      actualParent,
      actualTree,
      parsed,
      reason: "Workspace-mode commit cannot be replayed in isolated bare-tree mode.",
      status: "workspace_not_replayable",
      subject,
    };
  }

  return {
    actualParent,
    actualTree,
    parsed,
    reason: null,
    status: "replayable",
    subject,
  };
}

export function resolveRangeOids(repoRoot, baseRef, headRef, { includeRoot = false } = {}) {
  const headOid = git(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${headRef}^{commit}`]).stdout.trim();
  if (includeRoot) {
    const revOut = git(repoRoot, ["rev-list", "--reverse", headOid]).stdout.trim();
    return { baseOid: null, headOid, oids: revOut ? revOut.split(/\r?\n/).filter(Boolean) : [] };
  }
  const baseTarget = git(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`]).stdout.trim();
  const mbRes = git(repoRoot, ["merge-base", baseTarget, headOid], { allowFail: true });
  if (mbRes.status !== 0) {
    throw new Error(`No common ancestor between "${baseRef}" and "${headRef}" (pass --root for root/orphan history).`);
  }
  const mergeBase = mbRes.stdout.trim();
  const revOut = git(repoRoot, ["rev-list", "--reverse", `${mergeBase}..${headOid}`]).stdout.trim();
  const oids = revOut ? revOut.split(/\r?\n/).filter(Boolean) : [];
  return { baseOid: mergeBase, headOid, oids };
}

export function planReverifyRange({
  baseRef = "main",
  headRef = "HEAD",
  includeRoot = false,
  repoRoot,
  requireMode = "verified-only",
}) {
  const { baseOid, headOid, oids } = resolveRangeOids(repoRoot, baseRef, headRef, { includeRoot });
  const groupMap = new Map();
  const commits = [];

  for (const oid of oids) {
    const raw = git(repoRoot, ["cat-file", "commit", oid]).stdout;
    const info = classifyCommitObject(raw);
    if (info.status === "replayable") {
      const p = info.parsed.platform;
      if (!ALLOWED_PLATFORMS.has(p)) {
        commits.push({
          oid,
          reason: `Unsupported platform "${p}".`,
          status: "unparseable_verified_block",
          subject: info.subject,
        });
        continue;
      }
      if (!groupMap.has(p)) {
        groupMap.set(p, {
          commit_count: 0,
          platform: p,
          runs_on: PLATFORM_TO_GITHUB_OS[p],
        });
      }
      groupMap.get(p).commit_count += 1;
      commits.push({ oid, platform: p, status: "replayable", subject: info.subject });
    } else {
      commits.push({ oid, reason: info.reason, status: info.status, subject: info.subject });
    }
  }

  const groups = [...groupMap.values()].sort((a, b) => (a.platform < b.platform ? -1 : 1));
  const nonReplayable = commits.filter((c) => c.status !== "replayable").length;
  const malformedCount = commits.filter((c) => c.status === "unparseable_verified_block").length;
  const hasBlockingErrors =
    malformedCount > 0 || (requireMode === "all" && (commits.length === 0 || nonReplayable > 0));

  return {
    all_replayable: commits.length > 0 && nonReplayable === 0,
    base_oid: baseOid,
    commits,
    groups,
    has_blocking_errors: hasBlockingErrors,
    head_oid: headOid,
    malformed_commits: malformedCount,
    non_replayable_commits: nonReplayable,
    replayable_commits: commits.length - nonReplayable,
    total_commits: commits.length,
  };
}

export async function executeReverifyRange({
  baseRef = "main",
  filterPlatform = null,
  headRef = "HEAD",
  includeRoot = false,
  repoRoot,
  requireMode = "all",
  runCommandFn,
  timeoutMs = 180_000,
}) {
  const { baseOid, headOid, oids } = resolveRangeOids(repoRoot, baseRef, headRef, { includeRoot });
  const results = [];

  for (const oid of oids) {
    const raw = git(repoRoot, ["cat-file", "commit", oid]).stdout;
    const info = classifyCommitObject(raw);
    if (info.status !== "replayable") {
      results.push({ oid, reason: info.reason, status: info.status, subject: info.subject });
      continue;
    }

    const { actualParent, actualTree, parsed } = info;
    if (filterPlatform && parsed.platform !== filterPlatform) {
      results.push({
        oid,
        platform: parsed.platform,
        status: "skipped_matrix_leg",
        subject: info.subject,
      });
      continue;
    }
    if (parsed.platform !== process.platform) {
      results.push({
        actual_platform: process.platform,
        expected_platform: parsed.platform,
        oid,
        reason: `Commit recorded on ${parsed.platform}, current runner is ${process.platform}.`,
        status: "runtime_mismatch",
        subject: info.subject,
      });
      continue;
    }

    try {
      for (const cq of parsed.codeQuotes) {
        extractFrozenBlobQuote({
          endLine: cq.end_line,
          frozenOid: cq.ref === "P" ? actualParent : actualTree,
          rawPath: cq.path,
          ref: cq.ref,
          repoRoot,
          scanPrivacyFn: scanPublicTextPrivacy,
          startLine: cq.start_line,
        });
      }
      const candSet = new Set(listLsTreeEntries(repoRoot, actualTree).map((e) => e.path));
      if (parsed.before) {
        validateSnapshotArgv(parsed.before.argv, {
          candidatePathsSet: candSet,
          homeDir: os.homedir(),
          repoRoot,
          tmpDir: os.tmpdir(),
        });
      }
      validateSnapshotArgv(parsed.after.argv, {
        candidatePathsSet: candSet,
        homeDir: os.homedir(),
        repoRoot,
        tmpDir: os.tmpdir(),
      });
    } catch (err) {
      results.push({ oid, reason: err.message, status: "replay_failed", subject: info.subject });
      continue;
    }

    const runAttempt = async () => {
      let beforeNormSet = null;
      if (parsed.before) {
        if (!actualParent) {
          return { ok: false, permanent: true, reason: "Before declared on root commit." };
        }
        const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "evc-replay-b-"));
        try {
          const checkoutDir = path.join(tmpBase, "checkout");
          materializeTreeToDir(repoRoot, actualParent, checkoutDir, "Replay P");
          if (parsed.overlayPaths.length > 0) {
            applyOverlayFromTree(repoRoot, actualParent, actualTree, parsed.overlayPaths, checkoutDir);
          }
          let res;
          try {
            res = await runCommandFn(parsed.before.argv, checkoutDir, timeoutMs);
          } catch (err) {
            return { ok: false, permanent: true, reason: `Before spawn error: ${err.message}` };
          }
          if (res.timedOut || res.signal !== null) {
            return { ok: false, permanent: false, reason: "Before timed out or killed by signal." };
          }
          if ((res.exitCode === 126 || res.exitCode === 127) && parsed.before.exit_code !== res.exitCode) {
            return { ok: false, permanent: true, reason: `Before command not found/executable (${res.exitCode}).` };
          }
          const { normSet } = collectNormalizedLines(res.stdout, res.stderr, checkoutDir);
          beforeNormSet = normSet;
          const expectedNorm = parsed.before.quotes.map(normalizeLineForComparison);

          if (parsed.before.exit_code !== 0) {
            if (res.exitCode === 0) {
              return { ok: false, permanent: false, reason: "Before unexpectedly exited 0 on parent P." };
            }
            if (!expectedNorm.some((q) => normSet.has(q))) {
              return { ok: false, permanent: false, reason: "Before failed without matching recorded failure quote." };
            }
          } else {
            if (res.exitCode !== 0 || !expectedNorm.every((q) => normSet.has(q))) {
              return { ok: false, permanent: false, reason: "Before (exit 0) drifted from recorded output." };
            }
          }
        } finally {
          fs.rmSync(tmpBase, { recursive: true, force: true });
        }
      }

      const tmpAfter = fs.mkdtempSync(path.join(os.tmpdir(), "evc-replay-a-"));
      try {
        const checkoutDir = path.join(tmpAfter, "checkout");
        materializeTreeToDir(repoRoot, actualTree, checkoutDir, "Replay T");
        let res;
        try {
          res = await runCommandFn(parsed.after.argv, checkoutDir, timeoutMs);
        } catch (err) {
          return { ok: false, permanent: true, reason: `After spawn error: ${err.message}` };
        }
        if (res.timedOut || res.signal !== null || res.exitCode !== 0) {
          return {
            ok: false,
            permanent: false,
            reason: `After failed in clean-room replay (exit=${res.exitCode}, timedOut=${res.timedOut}).`,
          };
        }
        const { combined, normSet } = collectNormalizedLines(res.stdout, res.stderr, checkoutDir);
        if (ZERO_TESTS_RE.test(combined)) {
          return { ok: false, permanent: false, reason: "After exited 0 with zero passing tests." };
        }
        const expectedAfterNorm = parsed.after.quotes.map(normalizeLineForComparison);
        for (const q of expectedAfterNorm) {
          if (!normSet.has(q)) {
            return { ok: false, permanent: false, reason: `After missed recorded quote line: "${q}".` };
          }
        }
        if (parsed.before && parsed.before.exit_code === 0 && beforeNormSet) {
          const expectedBeforeNorm = parsed.before.quotes.map(normalizeLineForComparison);
          if (
            !expectedBeforeNorm.some((q) => !normSet.has(q)) &&
            !expectedAfterNorm.some((q) => !beforeNormSet.has(q))
          ) {
            return {
              ok: false,
              permanent: false,
              reason: "Output-flip (Before exit 0 -> After exit 0) did not differ during replay.",
            };
          }
        }
        return { ok: true };
      } finally {
        fs.rmSync(tmpAfter, { recursive: true, force: true });
      }
    };

    const first = await runAttempt();
    if (first.ok) {
      results.push({ oid, status: "replayed_ok", subject: info.subject });
    } else if (first.permanent) {
      results.push({ oid, reason: first.reason, status: "replay_failed", subject: info.subject });
    } else {
      const second = await runAttempt();
      results.push(
        second.ok
          ? {
              oid,
              reason: `Failed attempt 1 (${first.reason}), passed attempt 2 -> marked flaky.`,
              status: "flaky",
              subject: info.subject,
            }
          : { oid, reason: second.reason, status: "replay_failed", subject: info.subject },
      );
    }
  }

  const evaluated = results.filter((r) => r.status !== "skipped_matrix_leg");
  const okCount = evaluated.filter((r) => r.status === "replayed_ok").length;
  const passed =
    requireMode === "all"
      ? oids.length > 0 && evaluated.every((r) => r.status === "replayed_ok")
      : results.every(
          (r) =>
            r.status !== "replay_failed" &&
            r.status !== "flaky" &&
            r.status !== "unparseable_verified_block",
        );

  return {
    base_oid: baseOid,
    evaluated_commits: evaluated.length,
    head_oid: headOid,
    passed,
    replayed_ok_commits: okCount,
    require_mode: requireMode,
    results,
    total_commits: oids.length,
  };
}
