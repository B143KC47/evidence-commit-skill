/**
 * pr_dashboard.mjs — Stateless GitHub PR Review Dashboard renderer & media publisher.
 * Builds PR Review Map, diff focus anchors, code quotes, adaptive PNG/MP4 layouts, and
 * collapsible receipts directly from Git commit objects (`git cat-file commit`), with
 * hosted asset SHA-256 byte verification and 65,536-character budget protection.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cleanGitEnv,
  encodeCodeQuotePath,
  extractFrozenBlobQuote,
  git,
  guessCodeFenceLang,
  isTestOrFixturePath,
  parseCommitObjectHeaderAndBody,
  resolveEmptyTreeOid,
  sha256Hex,
} from "./git_tree.mjs";
import { loadLocalMediaAsset, MAX_IMAGE_BYTES, MAX_MP4_BYTES } from "./media.mjs";
import {
  assertNoReservedMarkers,
  parseContributorSpecs,
  parseVerifiedCommitBody,
  scanPublicTextPrivacy,
  stripInlineCodeSpans,
} from "./message.mjs";
import { formatPosixTokens } from "./shell_tokens.mjs";

export const GITHUB_MAX_PR_BODY_CHARS = 65_536;
const SAFETY_MARGIN_CHARS = 512;
const REPORT_START_MARKER = "<!-- evidence-commit-report:start -->";
const REPORT_END_MARKER = "<!-- evidence-commit-report:end -->";
const MAX_ATTACH_PER_CALL = 40;

const TRUSTED_HOSTED_ASSET_URL_RE =
  /^https:\/\/(?:github\.com\/user-attachments\/assets\/[0-9A-Za-z._-]+|(?:private-)?user-images\.githubusercontent\.com\/[0-9]+\/[0-9A-Za-z._-]+)$/;
const ALLOWED_ASSET_FETCH_HOST_RE =
  /^(?:github\.com|(?:objects|media|(?:private-)?user-images)\.githubusercontent\.com|github-production-user-asset-[0-9a-f]+\.s3(?:\.[a-z0-9-]+)?\.amazonaws\.com)$/i;

export function safeFenceForText(text) {
  let maxTicks = 2;
  for (const m of String(text ?? "").matchAll(/`+/g)) {
    if (m[0].length > maxTicks) maxTicks = m[0].length;
  }
  return "`".repeat(Math.max(3, maxTicks + 1));
}

function safeInlineCode(text) {
  const str = String(text ?? "").replace(/\r?\n/g, " ");
  if (!str) return "";
  let maxTicks = 0;
  for (const m of str.matchAll(/`+/g)) {
    if (m[0].length > maxTicks) maxTicks = m[0].length;
  }
  const delim = "`".repeat(maxTicks + 1);
  const pad =
    str.startsWith("`") || str.endsWith("`") || str.startsWith(" ") || str.endsWith(" ") ? " " : "";
  return `${delim}${pad}${str}${pad}${delim}`;
}

export function renderSafePrText(markdown, { inTableCell = false } = {}) {
  const str = String(markdown ?? "");
  const out = [];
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
        // Collapse embedded newlines inside inline code spans so they can never form standalone HTML comment lines!
        const span = str.slice(i, closed).replace(/\r?\n/g, " ");
        out.push(inTableCell ? span.replace(/\|/g, "\\|") : span);
        i = closed;
        continue;
      }
      out.push("\\`".repeat(tickCount));
      i += tickCount;
      continue;
    }

    let j = i;
    while (j < str.length && str[j] !== "`") j++;
    let seg = str.slice(i, j);
    seg = seg
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/\[/g, "\\[")
      .replace(/\]\(/g, "\\]\\(")
      .replace(/\b([a-z][a-z0-9+.-]*):\/\//gi, "$1\\://")
      .replace(/(^|[^A-Za-z0-9_`])(@[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)/g, "$1`$2`")
      .replace(
        /(^|[^A-Za-z0-9_&`])((?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#[1-9]\d*|GH-[1-9]\d*)/g,
        "$1`$2`",
      );
    if (inTableCell) seg = seg.replace(/\|/g, "\\|");
    out.push(seg);
    i = j;
  }
  return out.join("");
}

export function isPortraitViewport(viewportStr) {
  const m = /^(\d+)x(\d+)$/i.exec(String(viewportStr ?? "").trim());
  if (!m) return false;
  return Number(m[1]) > 0 && Number(m[2]) > Number(m[1]);
}

function isDocOrMetaPath(p) {
  return /\.(?:md|mdx|txt|rst)$/i.test(p) || /(?:^|\/)(?:LICENSE|CHANGELOG)/i.test(p);
}

function computePrimaryFocusCell({ effectiveHost, oid, parentOid, repoRoot, repoSlug, treeOid }) {
  const baseTree = parentOid || resolveEmptyTreeOid(repoRoot);
  const args = ["diff-tree", "--numstat", "-M", "--no-commit-id", "-r", "-z", baseTree, treeOid];
  const raw = git(repoRoot, args, { allowFail: true });
  if (raw.status !== 0) return "_changed files_";

  const tokens = (raw.stdout || "").split("\0");
  const sourceItems = [];
  let testCount = 0;
  let i = 0;
  while (i < tokens.length) {
    const entry = tokens[i];
    if (!entry) {
      i++;
      continue;
    }
    const parts = entry.split("\t");
    if (parts.length < 3) {
      i++;
      continue;
    }
    let filePath = parts[2];
    if (filePath === "" && i + 2 < tokens.length) {
      filePath = tokens[i + 2];
      i += 3;
    } else {
      i++;
    }
    const added = parts[0] === "-" ? 0 : Number(parts[0]) || 0;
    const deleted = parts[1] === "-" ? 0 : Number(parts[1]) || 0;
    if (isTestOrFixturePath(filePath)) testCount++;
    else if (!isDocOrMetaPath(filePath)) {
      sourceItems.push({ added, deleted, filePath, weight: added + deleted });
    }
  }
  if (sourceItems.length === 0) {
    return testCount > 0 ? "_tests only_" : "_docs / config_";
  }
  sourceItems.sort((a, b) => (b.weight !== a.weight ? b.weight - a.weight : a.filePath < b.filePath ? -1 : 1));
  const top = sourceItems.slice(0, 2).map((item) => {
    const base = path.posix.basename(item.filePath);
    const anchor = sha256Hex(Buffer.from(item.filePath, "utf8"));
    return `[${safeInlineCode(base).replace(/\|/g, "\\|")}](https://${effectiveHost}/${repoSlug}/commit/${oid}#diff-${anchor}) (\`+${item.added}/-${item.deleted}\`)`;
  });
  if (sourceItems.length > 2) top.push(`_+${sourceItems.length - 2} more_`);
  return top.join(", ");
}

function computeProofPills(parsed) {
  const pills = [];
  if (parsed.before) {
    pills.push(parsed.before.exit_code !== 0 ? "`Red→Green`" : "`Output flip`");
  } else {
    pills.push("`Snapshot`");
  }
  if (parsed.mode === "workspace") pills.push("`⚠️ Workspace`");
  if (parsed.codeQuotes.length > 0) pills.push("`Quote`");
  if (parsed.uiMedia) {
    pills.push(parsed.uiMedia.after.kind === "video" ? "`MP4`" : "`Image`");
  }
  return pills.join(" · ");
}

function assertSafeOwnerRepo(slug) {
  const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(slug);
  if (!m || m[1] === "." || m[1] === ".." || m[2] === "." || m[2] === "..") return null;
  return `${m[1]}/${m[2]}`;
}

export function parseRepoTargetInput(rawSlug, { allowCustomHost = false } = {}) {
  if (!rawSlug) return null;
  const trimmed = String(rawSlug)
    .trim()
    .replace(/^https?:\/\/(?:[^@/\s]+@)?/i, "")
    .replace(/\.git\/?$/i, "")
    .replace(/\/+$/, "");
  const parts = trimmed.split("/");
  let host = null;
  let ownerRepo = null;
  if (parts.length === 2) {
    ownerRepo = assertSafeOwnerRepo(trimmed);
  } else if (parts.length === 3 && /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(parts[0])) {
    host = parts[0].toLowerCase();
    ownerRepo = assertSafeOwnerRepo(`${parts[1]}/${parts[2]}`);
  }
  if (!ownerRepo) {
    throw new Error('Invalid --repo slug: expected "owner/repo" (or "host/owner/repo" with --allow-custom-origin).');
  }
  if (!allowCustomHost && host && host !== "github.com") {
    throw new Error('Invalid --repo slug: expected "owner/repo" on github.com (or pass --allow-custom-origin).');
  }
  return { host, slug: ownerRepo };
}

export function parseOriginHostAndSlugFromUrl(rawUrl) {
  const url = String(rawUrl ?? "").trim();
  const m =
    /^(?:https:\/\/(?:[^@/\s]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,})(?::\d+)?\/|ssh:\/\/(?:[^@/\s]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,})(?::\d+)?\/|git@([A-Za-z0-9.-]+\.[A-Za-z]{2,}):)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
      url,
    );
  if (!m) return null;
  const host = (m[1] || m[2] || m[3]).toLowerCase();
  const slug = assertSafeOwnerRepo(m[4]);
  return slug ? { host, slug } : null;
}

function isTrustedHostedAssetUrl(urlStr, effectiveHost = "github.com") {
  if (!urlStr || urlStr.includes("..")) return false;
  if (TRUSTED_HOSTED_ASSET_URL_RE.test(urlStr)) return true;
  if (effectiveHost !== "github.com") {
    try {
      const u = new URL(urlStr);
      return (
        u.protocol === "https:" &&
        !u.username &&
        !u.password &&
        u.port === "" &&
        u.hostname.toLowerCase() === effectiveHost &&
        /^\/(?:user-attachments\/assets\/|storage\/user\/)[0-9A-Za-z._/-]+$/.test(u.pathname)
      );
    } catch {
      return false;
    }
  }
  return false;
}

export async function verifyHostedAssetBytes(
  assetUrl,
  expectedSha256,
  {
    allowPrivateUnverifiedAssets = false,
    effectiveHost = "github.com",
    fetchFn = globalThis.fetch,
    mediaKind = "image",
  } = {},
) {
  if (!isTrustedHostedAssetUrl(assetUrl, effectiveHost)) {
    throw new Error(`Untrusted hosted asset URL "${assetUrl}".`);
  }
  const label = mediaKind === "video" ? "video" : "image";
  const maxBytes = mediaKind === "video" ? MAX_MP4_BYTES : MAX_IMAGE_BYTES;
  const mockMapPath = process.env.PROOF_COMMIT_MOCK_ASSET_MAP;
  if (mockMapPath) {
    const map = JSON.parse(fs.readFileSync(mockMapPath, "utf8"));
    const mapped = map[assetUrl];
    if (!mapped || !fs.existsSync(mapped)) {
      if (allowPrivateUnverifiedAssets) return { httpStatus: 404, verifiedBytes: false };
      throw new Error(`Hosted ${label} fetch failed (HTTP 404 in mock map).`);
    }
    const buf = fs.readFileSync(mapped);
    if (buf.length > maxBytes) throw new Error(`Hosted ${label} exceeds size limit.`);
    if (sha256Hex(buf) !== expectedSha256) {
      throw new Error(`Hosted ${label} SHA-256 mismatch.`);
    }
    return { httpStatus: 200, verifiedBytes: true };
  }

  let currentUrl = assetUrl;
  let res = null;
  for (let hop = 0; hop <= 5; hop++) {
    const parsed = new URL(currentUrl);
    const allowedHost =
      parsed.protocol === "https:" &&
      parsed.port === "" &&
      !parsed.username &&
      !parsed.password &&
      (ALLOWED_ASSET_FETCH_HOST_RE.test(parsed.hostname) ||
        parsed.hostname.toLowerCase() === effectiveHost);
    if (!allowedHost) {
      throw new Error(`Blocked redirect to untrusted host "${parsed.hostname}".`);
    }
    res = await fetchFn(currentUrl, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error(`Redirect HTTP ${res.status} without Location header.`);
      currentUrl = new URL(loc, currentUrl).toString();
      if (hop === 5) throw new Error("Hosted asset exceeded maximum redirect hops.");
      continue;
    }
    break;
  }

  if (res.status === 401 || res.status === 403 || res.status === 404) {
    if (allowPrivateUnverifiedAssets) return { httpStatus: res.status, verifiedBytes: false };
    throw new Error(`Hosted ${label} returned HTTP ${res.status}.`);
  }
  if (res.status !== 200) {
    throw new Error(`Hosted ${label} returned unexpected HTTP ${res.status} (206 partial content rejected).`);
  }
  const ct = String(res.headers.get("content-type") || "").toLowerCase();
  if (ct.startsWith("text/html")) {
    if (allowPrivateUnverifiedAssets) return { httpStatus: 200, verifiedBytes: false };
    throw new Error(`Hosted ${label} returned HTML login gate instead of media bytes.`);
  }
  const cl = Number(res.headers.get("content-length") || 0);
  if (cl > maxBytes) throw new Error(`Hosted ${label} exceeds size limit.`);

  let buf;
  if (res.body && typeof res.body[Symbol.asyncIterator] === "function") {
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      const b = Buffer.from(chunk);
      total += b.length;
      if (total > maxBytes) throw new Error(`Hosted ${label} exceeds size limit.`);
      chunks.push(b);
    }
    buf = Buffer.concat(chunks, total);
  } else {
    buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`Hosted ${label} exceeds size limit.`);
  }

  if (sha256Hex(buf) !== expectedSha256) {
    throw new Error(`Hosted ${label} SHA-256 mismatch.`);
  }
  return { httpStatus: 200, verifiedBytes: true };
}

function matchCommonMarkOpenFence(line) {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const [, marker, rest] = m;
  // CommonMark rule: backtick fence info string cannot contain backticks (rejects single-line ```foo```!)
  if (marker[0] === "`" && rest.includes("`")) return null;
  return marker;
}

function isCommonMarkCloseFence(line, openFence) {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return Boolean(m && m[1][0] === openFence[0] && m[1].length >= openFence.length);
}

function stripFencesAndInlineCode(md) {
  const out = [];
  let fence = null;
  for (const line of String(md ?? "").replace(/\r\n/g, "\n").split("\n")) {
    if (!fence) {
      const opened = matchCommonMarkOpenFence(line);
      if (opened) {
        fence = opened;
        out.push("");
        continue;
      }
      out.push(line);
    } else {
      if (isCommonMarkCloseFence(line, fence)) fence = null;
      out.push("");
    }
  }
  return stripInlineCodeSpans(out.join("\n"));
}

function mapOutsideFences(md, fn) {
  const out = [];
  let fence = null;
  for (const line of String(md ?? "").replace(/\r\n/g, "\n").split("\n")) {
    if (!fence) {
      const opened = matchCommonMarkOpenFence(line);
      if (opened) {
        fence = opened;
        out.push(line);
        continue;
      }
      out.push(fn(line));
    } else {
      if (isCommonMarkCloseFence(line, fence)) fence = null;
      out.push(line);
    }
  }
  return out.join("\n");
}

function extractReportBlock(bodyText) {
  if (!bodyText) return null;
  const norm = String(bodyText).replace(/\r\n/g, "\n");
  const rawLines = norm.split("\n");
  const maskedLines = stripFencesAndInlineCode(norm).split("\n");

  const startLines = [];
  const endLines = [];
  let offset = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const maskedTrim = (maskedLines[i] || "").trim();
    if (maskedTrim === REPORT_START_MARKER) {
      startLines.push({ endOffset: offset + rawLines[i].length, startOffset: offset });
    } else if (maskedTrim === REPORT_END_MARKER) {
      endLines.push({ endOffset: offset + rawLines[i].length, startOffset: offset });
    }
    offset += rawLines[i].length + 1;
  }

  if (startLines.length === 0 && endLines.length === 0) return null;
  if (
    startLines.length !== 1 ||
    endLines.length !== 1 ||
    endLines[0].startOffset <= startLines[0].startOffset
  ) {
    throw new Error("Corrupted or duplicate evidence-commit report boundary markers in PR body.");
  }
  return {
    endIdx: endLines[0].endOffset,
    inner: norm.slice(startLines[0].endOffset, endLines[0].startOffset).trim(),
    startIdx: startLines[0].startOffset,
  };
}

function mergeReportBlock(existingBody, closesIssue, reportInner) {
  const normExisting = existingBody ? String(existingBody).replace(/\r\n/g, "\n") : null;
  const wrapped = `${REPORT_START_MARKER}\n${reportInner.trim()}\n${REPORT_END_MARKER}`;
  const parsed = extractReportBlock(normExisting);
  if (parsed) {
    return `${normExisting.slice(0, parsed.startIdx)}${wrapped}${normExisting.slice(parsed.endIdx)}`.replace(
      /\s*$/,
      "\n",
    );
  }
  const parts = [];
  if (normExisting && normExisting.trim()) {
    parts.push(normExisting.trim());
  } else if (closesIssue) {
    parts.push(`Closes #${String(closesIssue).replace(/^#/, "")}`);
  }
  if (parts.length > 0) parts.push("");
  parts.push(wrapped, "");
  return parts.join("\n");
}

function parseHostedSlots(bodyText, effectiveHost) {
  const map = new Map();
  const block = extractReportBlock(bodyText);
  if (!block) return map;
  const clean = stripFencesAndInlineCode(block.inner);

  for (const m of clean.matchAll(/!\[(evc-[0-9a-f]{8}-(?:before|after)-[0-9a-f]{12})\]\(([^)\s]+)\)/g)) {
    if (isTrustedHostedAssetUrl(m[2], effectiveHost)) map.set(m[1], m[2]);
  }
  let activeVid = null;
  for (const line of clean.split("\n")) {
    const trimmed = line.trim();
    const vm = /^<!--\s*evc:media:([0-9a-f]{40,64}):(before|after):(begin|end)\s*-->$/.exec(trimmed);
    if (vm) {
      const key = `evc:media:${vm[1]}:${vm[2]}`;
      activeVid = vm[3] === "begin" ? key : null;
      continue;
    }
    if (activeVid && isTrustedHostedAssetUrl(trimmed, effectiveHost)) {
      map.set(activeVid, trimmed);
    }
  }
  return map;
}

function normalizeReportForCompare(reportInner, expectedSlots) {
  let activeVid = null;
  const vidSet = new Set(expectedSlots.filter((s) => s.startsWith("evc:media:")));
  const imgSlots = expectedSlots.filter((s) => !s.startsWith("evc:media:"));
  return mapOutsideFences(reportInner, (line) => {
    const strippedLine = stripInlineCodeSpans(line);
    const t = strippedLine.trim();
    const vm = /^<!--\s*evc:media:([0-9a-f]{40,64}):(before|after):(begin|end)\s*-->$/.exec(t);
    if (vm) {
      const k = `evc:media:${vm[1]}:${vm[2]}`;
      if (vm[3] === "begin" && vidSet.has(k)) activeVid = k;
      else if (vm[3] === "end" && activeVid === k) activeVid = null;
      return line;
    }
    if (activeVid) {
      const rawTrim = line.trim();
      if (/^!\[recording\]\(\.\/evc-/.test(rawTrim) || /^https:\/\/[^\s<>()]+$/.test(rawTrim)) {
        return `<HOSTED_VIDEO_ASSET:${activeVid}>`;
      }
      return line;
    }
    let out = line;
    for (const tag of imgSlots) {
      const esc = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`!\\[(${esc})\\]\\((?:https:\\/\\/[^)\\s]+|\\.\\/[^)\\s]+)\\)`, "g");
      if (re.test(strippedLine)) {
        out = out.replace(re, "![$1](<HOSTED_ASSET>)");
      }
    }
    return out;
  }).trim();
}

export function buildPrReport({
  allowPrivateUnverifiedAssets = false,
  baseBranch,
  branchContributors = { implementation: [], planning: [], review: [] },
  commonDir,
  effectiveHost,
  existingHosted = new Map(),
  headOid,
  isMockAssetMap = false,
  missingCommits = [],
  outsideCharsCount = 0,
  repoRoot,
  repoSlug,
  skipPushCheck = false,
  stageDir,
  verifiedCommits,
}) {
  const maxBudget =
    GITHUB_MAX_PR_BODY_CHARS -
    Math.max(0, outsideCharsCount) -
    REPORT_START_MARKER.length -
    REPORT_END_MARKER.length -
    SAFETY_MARGIN_CHARS;

  const prepared = verifiedCommits.map((item, idx) => {
    const { actualParent, actualTree, oid, parsed } = item;
    const resolvedQuotes = parsed.codeQuotes.map((cq) =>
      extractFrozenBlobQuote({
        endLine: cq.end_line,
        frozenOid: cq.ref === "P" ? actualParent : actualTree,
        rawPath: cq.path,
        ref: cq.ref,
        repoRoot,
        scanPrivacyFn: scanPublicTextPrivacy,
        startLine: cq.start_line,
      }),
    );
    const focusCell = computePrimaryFocusCell({
      effectiveHost,
      oid,
      parentOid: actualParent,
      repoRoot,
      repoSlug,
      treeOid: actualTree,
    });
    return {
      ...item,
      focusCell,
      indexNo: idx + 1,
      pills: computeProofPills(parsed),
      resolvedQuotes,
    };
  });

  for (let degradeLevel = 0; degradeLevel <= 3; degradeLevel++) {
    const expectedSlots = [];
    const expectedDigests = new Map();
    const expectedKinds = new Map();
    const pendingAttachments = [];
    const videoLocalFiles = new Map();

    const lines = [
      "## Verification Evidence (`evidence-commit`)",
      "",
      `- **Verified commits:** ${verifiedCommits.length} / ${verifiedCommits.length + missingCommits.length} · **Base:** \`${baseBranch}\` → **Head:** \`${headOid.slice(0, 8)}\``,
      "- **Merge note:** _Use a merge commit or fast-forward to preserve commit-level replayability; squash/rebase rewrites commit OIDs._",
    ];
    if (skipPushCheck) lines.push("- **Push/base check:** `SKIPPED (--skip-push-check)`");
    if (allowPrivateUnverifiedAssets) {
      lines.push("- **Asset byte check:** `SKIPPED (--allow-private-unverified-assets)`");
    } else if (isMockAssetMap) {
      lines.push("- **Asset byte check:** `MOCKED (PROOF_COMMIT_MOCK_ASSET_MAP)`");
    }
    for (const [label, list] of [
      ["Branch AI-Planned-By", branchContributors.planning],
      ["Branch AI-Implemented-By", branchContributors.implementation],
      ["Branch AI-Reviewed-By", branchContributors.review],
    ]) {
      if (list && list.length > 0) {
        lines.push(
          `- **${label}:** ${list.map((c) => `${safeInlineCode(c.model)} via ${safeInlineCode(c.harness)}`).join(", ")} _(self-attested)_`,
        );
      }
    }
    if (missingCommits.length > 0) {
      lines.push(`- **Unverified gaps:** ${missingCommits.map((g) => safeInlineCode(g)).join("; ")}`);
    }

    lines.push(
      "",
      "### Commit Review Map",
      "",
      "| # | Commit | Summary | Primary Focus | Proof |",
      "| :---: | :--- | :--- | :--- | :--- |",
    );
    for (const c of prepared) {
      const shortSha = c.oid.slice(0, 8);
      const subj = renderSafePrText(c.parsed.subject, { inTableCell: true });
      lines.push(
        `| ${c.indexNo} | [\`${shortSha}\`](https://${effectiveHost}/${repoSlug}/commit/${c.oid}) | ${subj} | ${c.focusCell} | ${c.pills} |`,
      );
    }

    for (const c of prepared) {
      const { actualParent, indexNo, oid, parsed, resolvedQuotes } = c;
      const shortSha = oid.slice(0, 8);
      lines.push("", `### ${indexNo}. \`${shortSha}\` — ${renderSafePrText(parsed.subject)}`);

      if (parsed.authorBody && degradeLevel < 3) {
        const bodyNote =
          degradeLevel >= 2 && parsed.authorBody.includes("\n\n")
            ? `${parsed.authorBody.split("\n\n")[0]} …`
            : parsed.authorBody;
        lines.push("", renderSafePrText(bodyNote));
      }

      for (const [label, list] of [
        ["AI-Planned-By", parsed.contributors.planning],
        ["AI-Implemented-By", parsed.contributors.implementation],
        ["AI-Reviewed-By", parsed.contributors.review],
      ]) {
        if (list.length > 0) {
          lines.push(
            `- **${label}:** ${list.map((x) => `${safeInlineCode(x.model)} via ${safeInlineCode(x.harness)}`).join(", ")} _(self-attested)_`,
          );
        }
      }

      if (resolvedQuotes.length > 0) {
        for (const q of resolvedQuotes) {
          const targetOid = q.ref === "P" ? actualParent : oid;
          const url = `https://${effectiveHost}/${repoSlug}/blob/${targetOid}/${encodeCodeQuotePath(q.path)}#L${q.start_line}-L${q.end_line}`;
          lines.push(
            "",
            `- [${safeInlineCode(`${q.ref}:${q.path}#L${q.start_line}-L${q.end_line}`)}](${url})`,
          );
          if (degradeLevel < 3) {
            const fence = safeFenceForText(q.display_text);
            lines.push(`${fence}${guessCodeFenceLang(q.path)}`, q.display_text, fence);
          }
        }
      }

      if (parsed.uiMedia) {
        const ui = parsed.uiMedia;
        const isVid = ui.after.kind === "video";
        if (isVid) {
          const buildVidSlot = (kind, slotMeta) => {
            if (!slotMeta) return ["_N/A (new surface)_"];
            const slotKey = `evc:media:${oid}:${kind}`;
            const fileName = `evc-${shortSha}-${kind}-${slotMeta.sha256.slice(0, 12)}.mp4`;
            expectedSlots.push(slotKey);
            expectedDigests.set(slotKey, slotMeta.sha256);
            expectedKinds.set(slotKey, "video");
            videoLocalFiles.set(slotKey, fileName);

            let mediaLine;
            if (existingHosted.has(slotKey)) {
              mediaLine = existingHosted.get(slotKey);
            } else {
              const bytes = loadLocalMediaAsset(commonDir, slotMeta.sha256, "mp4");
              fs.writeFileSync(path.join(stageDir, fileName), bytes);
              pendingAttachments.push({ fileName, slotKey });
              mediaLine = `![recording](./${fileName})`;
            }
            return [`<!-- evc:media:${oid}:${kind}:begin -->`, "", mediaLine, "", `<!-- evc:media:${oid}:${kind}:end -->`];
          };

          lines.push(
            "",
            `**Visual Proof — MP4** (route ${safeInlineCode(ui.route)}, viewport ${safeInlineCode(ui.viewport)}):`,
          );
          if (isPortraitViewport(ui.viewport)) {
            lines.push(
              "",
              "<table>",
              "<tr><th>Before</th><th>After</th></tr>",
              "<tr>",
              "<td>",
              "",
              ...buildVidSlot("before", ui.before),
              "",
              "</td>",
              "<td>",
              "",
              ...buildVidSlot("after", ui.after),
              "",
              "</td>",
              "</tr>",
              "</table>",
            );
          } else {
            lines.push(
              "",
              "#### Before",
              "",
              ...buildVidSlot("before", ui.before),
              "",
              "#### After",
              "",
              ...buildVidSlot("after", ui.after),
            );
          }
        } else {
          const resolveImgSlot = (kind, slotMeta) => {
            if (!slotMeta) return "_N/A (new surface)_";
            const tag = `evc-${shortSha}-${kind}-${slotMeta.sha256.slice(0, 12)}`;
            expectedSlots.push(tag);
            expectedDigests.set(tag, slotMeta.sha256);
            expectedKinds.set(tag, "image");
            if (existingHosted.has(tag)) {
              return `![${tag}](${existingHosted.get(tag)})`;
            }
            const fileName = `${tag}.${slotMeta.ext}`;
            const bytes = loadLocalMediaAsset(commonDir, slotMeta.sha256, slotMeta.ext);
            fs.writeFileSync(path.join(stageDir, fileName), bytes);
            pendingAttachments.push({ fileName, slotKey: tag });
            return `![${tag}](./${fileName})`;
          };
          lines.push(
            "",
            `**Visual Proof** (route ${safeInlineCode(ui.route)}, viewport ${safeInlineCode(ui.viewport)}):`,
            "",
            "| Before | After |",
            "| :---: | :---: |",
            `| ${resolveImgSlot("before", ui.before)} | ${resolveImgSlot("after", ui.after)} |`,
          );
        }
      }

      const exitLabel = parsed.before
        ? `exit ${parsed.before.exit_code} → ${parsed.after.exit_code}`
        : `exit ${parsed.after.exit_code}`;
      lines.push(
        "",
        "<details>",
        `<summary>Verification Receipt (<code>${parsed.mode} · ${parsed.platform} · ${exitLabel}</code>)</summary>`,
        "",
        `- **Tree:** \`${c.actualTree.slice(0, 12)}\` · **Parent:** \`${actualParent ? actualParent.slice(0, 12) : "root"}\``,
      );
      if (parsed.overlayPaths.length > 0) {
        lines.push(`- **Overlay:** ${parsed.overlayPaths.map(safeInlineCode).join(", ")}`);
      }
      if (degradeLevel === 0) {
        if (parsed.before) {
          const bCmd = formatPosixTokens(parsed.before.argv);
          const bTxt = parsed.before.quotes.join("\n");
          const f = safeFenceForText(bTxt);
          lines.push("", `**Before** (${safeInlineCode(bCmd)}, exit \`${parsed.before.exit_code}\`):`, `${f}text`, bTxt, f);
        }
        const aCmd = formatPosixTokens(parsed.after.argv);
        const aTxt = parsed.after.quotes.join("\n");
        const f = safeFenceForText(aTxt);
        lines.push("", `**After** (${safeInlineCode(aCmd)}, exit \`${parsed.after.exit_code}\`):`, `${f}text`, aTxt, f);
      }
      lines.push("", "</details>");
    }

    const reportInner = lines.join("\n");
    const estimatedPostAttachLen = reportInner.length + pendingAttachments.length * 96;
    if (estimatedPostAttachLen <= maxBudget) {
      return {
        degradeLevel,
        expectedDigests,
        expectedKinds,
        expectedReportInner: reportInner,
        expectedSlots,
        pendingAttachments,
        videoLocalFiles,
      };
    }
  }

  throw new Error(
    `PR_BODY_BUDGET_EXCEEDED: verification report exceeds GitHub's ${GITHUB_MAX_PR_BODY_CHARS}-char limit; split into smaller stacked PRs.`,
  );
}

function invokeGh(cwd, ghArgs, ghOverride, ghHost = "github.com") {
  const rawBin = ghOverride || process.env.PROOF_COMMIT_GH_BIN || "gh";
  const bin = /[/\\]/.test(rawBin) ? path.resolve(rawBin) : rawBin;
  const isScript = /\.(?:mjs|js|cjs)$/i.test(bin);
  const res = spawnSync(isScript ? process.execPath : bin, isScript ? [bin, ...ghArgs] : ghArgs, {
    cwd,
    encoding: "utf8",
    env: cleanGitEnv({ GH_HOST: ghHost }),
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (res.error) throw res.error;
  return res;
}

function resolveRemoteBranchOid(repoRoot, branchName) {
  const fullRef = `refs/heads/${branchName}`;
  const out = git(repoRoot, ["ls-remote", "--heads", "origin", fullRef]).stdout;
  for (const line of out.split(/\r?\n/)) {
    const [oid, ref] = line.trim().split(/\s+/);
    if (ref === fullRef && /^[0-9a-f]{40,64}$/i.test(oid)) return oid;
  }
  return null;
}

export async function runPublishPr({ commonDir, flags, multi, repoRoot }) {
  const headOid = git(repoRoot, ["rev-parse", "HEAD"]).stdout.trim();
  const headBranch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();
  if (!headBranch || headBranch === "HEAD") {
    throw new Error("`publish-pr` requires a named branch (not detached HEAD).");
  }
  const baseBranch = String(flags.base || "main").replace(/^origin\//, "");
  if (
    !baseBranch ||
    baseBranch.startsWith("-") ||
    git(repoRoot, ["check-ref-format", "--branch", baseBranch], { allowFail: true }).status !== 0
  ) {
    throw new Error(`Invalid --base branch "${baseBranch}".`);
  }
  if (headBranch === baseBranch) {
    throw new Error(`Refusing to run \`publish-pr\` directly on base branch "${baseBranch}".`);
  }
  if (flags.closes !== undefined && !/^[1-9]\d{0,8}$/.test(String(flags.closes).replace(/^#/, ""))) {
    throw new Error("Invalid --closes: expected positive issue number.");
  }

  const originRes = git(repoRoot, ["remote", "get-url", "origin"], { allowFail: true });
  const originInfo = originRes.status === 0 ? parseOriginHostAndSlugFromUrl(originRes.stdout) : null;
  const repoTarget = flags.repo
    ? parseRepoTargetInput(flags.repo, { allowCustomHost: Boolean(flags["allow-custom-origin"]) })
    : null;
  const repoSlug = repoTarget
    ? repoTarget.slug
    : flags["allow-custom-origin"]
      ? originInfo?.slug || null
      : originInfo?.host === "github.com"
        ? originInfo.slug
        : null;
  if (!repoSlug) {
    throw new Error("Could not determine repository slug (`owner/repo`). Pass `--repo owner/repo` or configure `origin`.");
  }
  if (flags["allow-custom-origin"] && !originInfo?.host && !repoTarget?.host) {
    throw new Error('With --allow-custom-origin and a non-URL origin, pass host-qualified `--repo "host/owner/repo"`.');
  }
  const effectiveHost = flags["allow-custom-origin"]
    ? (repoTarget?.host || originInfo?.host).toLowerCase()
    : "github.com";

  let baseRangeRef = baseBranch;
  let remoteBaseOid = null;
  if (!flags["skip-push-check"]) {
    if (originRes.status !== 0) {
      throw new Error('No git remote "origin" configured; push branch before running `publish-pr`.');
    }
    if (!flags["allow-custom-origin"]) {
      if (originInfo?.host !== "github.com" || originInfo.slug.toLowerCase() !== repoSlug.toLowerCase()) {
        throw new Error(`Remote "origin" does not match github.com/${repoSlug}.`);
      }
    }
    const remoteHead = resolveRemoteBranchOid(repoRoot, headBranch);
    if (remoteHead !== headOid) {
      throw new Error(`Local HEAD (${headOid.slice(0, 8)}) != remote origin/${headBranch} (${remoteHead?.slice(0, 8) || "unpushed"}). Push first.`);
    }
    remoteBaseOid = resolveRemoteBranchOid(repoRoot, baseBranch);
    if (!remoteBaseOid) throw new Error(`Base branch "${baseBranch}" not found on origin.`);
    if (git(repoRoot, ["cat-file", "-e", `${remoteBaseOid}^{commit}`], { allowFail: true }).status !== 0) {
      git(repoRoot, ["fetch", "--no-tags", "--quiet", "origin", `refs/heads/${baseBranch}`]);
    }
    baseRangeRef = remoteBaseOid;
  } else if (
    git(repoRoot, ["rev-parse", "--verify", `origin/${baseBranch}`], { allowFail: true }).status === 0
  ) {
    baseRangeRef = `origin/${baseBranch}`;
  }

  const commitOids = git(repoRoot, ["rev-list", "--reverse", `${baseRangeRef}..${headOid}`])
    .stdout.trim()
    .split(/\r?\n/)
    .filter(Boolean);
  if (commitOids.length === 0) {
    throw new Error(`No commits in range ${baseBranch}..HEAD.`);
  }

  const verifiedCommits = [];
  const missingCommits = [];
  for (const oid of commitOids) {
    const raw = git(repoRoot, ["cat-file", "commit", oid]).stdout;
    const { actualParent, actualTree, bodyBlock, parentCount } = parseCommitObjectHeaderAndBody(raw);
    if (parentCount > 1) {
      missingCommits.push(`${oid.slice(0, 8)} (merge commit)`);
      continue;
    }
    try {
      const parsed = parseVerifiedCommitBody(bodyBlock);
      verifiedCommits.push({ actualParent, actualTree, oid, parsed });
    } catch (err) {
      missingCommits.push(`${oid.slice(0, 8)} (${err.message})`);
    }
  }
  if (missingCommits.length > 0 && !flags["allow-partial-commits"]) {
    throw new Error(`Cannot certify PR: unverified commits in range: ${missingCommits.join("; ")}`);
  }

  const prTitle = String(
    flags.title || verifiedCommits[verifiedCommits.length - 1]?.parsed.subject || headBranch,
  ).trim();
  if (!prTitle || prTitle.length > 240 || /[\r\n\x00-\x1f]/.test(prTitle)) {
    throw new Error("Invalid PR title.");
  }
  scanPublicTextPrivacy(prTitle, "pr_title");

  const branchContributors = {
    implementation: parseContributorSpecs(multi["implemented-by"], "--implemented-by"),
    planning: parseContributorSpecs(multi["planned-by"], "--planned-by"),
    review: parseContributorSpecs(multi["reviewed-by"], "--reviewed-by"),
  };

  const ghOverride = flags["gh-bin"] ? path.resolve(flags["gh-bin"]) : null;
  const repoArgs = ["--repo", `${effectiveHost}/${repoSlug}`];
  const jsonFields =
    "number,url,body,headRefOid,baseRefName,baseRefOid,headRefName,state,isCrossRepository,headRepositoryOwner,headRepository";

  const isSameRepoPr = (pr) => {
    if (!pr || pr.isCrossRepository !== false) return false;
    const owner = pr.headRepositoryOwner?.login;
    const name = pr.headRepository?.name;
    if (!owner || !name || `${owner}/${name}`.toLowerCase() !== repoSlug.toLowerCase()) return false;
    try {
      const u = new URL(String(pr.url || ""));
      return u.protocol === "https:" && u.hostname.toLowerCase() === effectiveHost;
    } catch {
      return false;
    }
  };

  const assertPrTarget = (pr, label) => {
    if (String(pr.state || "").toUpperCase() !== "OPEN") {
      throw new Error(`${label} PR #${pr.number} state is "${pr.state || "<missing>"}", expected OPEN.`);
    }
    if (!isSameRepoPr(pr)) {
      throw new Error(`${label} PR #${pr.number} is cross-repository or mismatched.`);
    }
    if (pr.headRefOid !== headOid) {
      throw new Error(`${label} PR #${pr.number} headRefOid != local HEAD.`);
    }
    if (!/^[0-9a-f]{40,64}$/i.test(String(pr.baseRefOid || ""))) {
      throw new Error(`${label} PR #${pr.number} missing valid baseRefOid.`);
    }
    if (remoteBaseOid && pr.baseRefOid !== remoteBaseOid) {
      const anc =
        git(repoRoot, ["merge-base", "--is-ancestor", pr.baseRefOid, remoteBaseOid], {
          allowFail: true,
        }).status === 0;
      const sameRange =
        anc &&
        git(repoRoot, ["rev-list", "--reverse", `${pr.baseRefOid}..${headOid}`])
          .stdout.trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .join(",") === commitOids.join(",");
      if (!sameRange) {
        throw new Error(`${label} PR #${pr.number} baseRefOid diverges from verified origin/${baseBranch} commit range.`);
      }
    }
  };

  const listOpenPr = () => {
    const r = invokeGh(
      repoRoot,
      ["pr", "list", ...repoArgs, "--state", "open", "--base", baseBranch, "--head", headBranch, "--json", jsonFields],
      ghOverride,
      effectiveHost,
    );
    if (r.status !== 0) {
      throw new Error(`gh pr list failed (exit ${r.status}): ${(r.stderr || r.stdout || "").trim()}`);
    }
    const arr = JSON.parse(r.stdout);
    return arr.find((p) => isSameRepoPr(p) && p.baseRefName === baseBranch && p.headRefName === headBranch) || null;
  };

  const viewPr = (num) => {
    const r = invokeGh(repoRoot, ["pr", "view", String(num), ...repoArgs, "--json", jsonFields], ghOverride, effectiveHost);
    if (r.status !== 0) {
      throw new Error(`gh pr view #${num} failed: ${(r.stderr || r.stdout || "").trim()}`);
    }
    return JSON.parse(r.stdout);
  };

  const existingPr = listOpenPr();
  if (existingPr) assertPrTarget(existingPr, "Open");

  const candidateExistingUrls = parseHostedSlots(existingPr?.body || "", effectiveHost);
  const verifiedExistingHosted = new Map();
  if (candidateExistingUrls.size > 0) {
    const expectedBySlot = new Map();
    for (const c of verifiedCommits) {
      const ui = c.parsed.uiMedia;
      if (!ui) continue;
      for (const kind of ["before", "after"]) {
        const meta = ui[kind];
        if (!meta) continue;
        const slotKey =
          meta.kind === "video"
            ? `evc:media:${c.oid}:${kind}`
            : `evc-${c.oid.slice(0, 8)}-${kind}-${meta.sha256.slice(0, 12)}`;
        expectedBySlot.set(slotKey, meta);
      }
    }
    for (const [slotKey, url] of candidateExistingUrls.entries()) {
      const meta = expectedBySlot.get(slotKey);
      if (!meta) continue;
      const hasLocalCopy = fs.existsSync(
        path.join(commonDir, "proof-commit", "media", `${meta.sha256}.${meta.ext}`),
      );
      try {
        const check = await verifyHostedAssetBytes(url, meta.sha256, {
          allowPrivateUnverifiedAssets: Boolean(flags["allow-private-unverified-assets"]),
          effectiveHost,
          mediaKind: meta.kind,
        });
        if (check.verifiedBytes || (check.httpStatus !== 404 || !hasLocalCopy)) {
          verifiedExistingHosted.set(slotKey, url);
        }
      } catch {
        // Tampered or stale hosted URL -> re-upload cleanly from local store!
      }
    }
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "evc-pr-"));
  try {
    const scaffold = mergeReportBlock(existingPr?.body || null, flags.closes, "X");
    const {
      expectedDigests,
      expectedKinds,
      expectedReportInner,
      expectedSlots,
      pendingAttachments,
      videoLocalFiles,
    } = buildPrReport({
      allowPrivateUnverifiedAssets: Boolean(flags["allow-private-unverified-assets"]),
      baseBranch,
      branchContributors,
      commonDir,
      effectiveHost,
      existingHosted: verifiedExistingHosted,
      headOid,
      isMockAssetMap: Boolean(process.env.PROOF_COMMIT_MOCK_ASSET_MAP),
      missingCommits,
      outsideCharsCount: Math.max(0, scaffold.length - 1),
      repoRoot,
      repoSlug,
      skipPushCheck: Boolean(flags["skip-push-check"]),
      stageDir,
      verifiedCommits,
    });

    const applyKnownHosted = (knownMap) => {
      let activeVid = null;
      return mapOutsideFences(expectedReportInner, (line) => {
        const stripped = stripInlineCodeSpans(line).trim();
        const vm = /^<!--\s*evc:media:([0-9a-f]{40,64}):(before|after):(begin|end)\s*-->$/.exec(stripped);
        if (vm) {
          const k = `evc:media:${vm[1]}:${vm[2]}`;
          activeVid = vm[3] === "begin" ? k : null;
          return line;
        }
        if (activeVid) {
          const hosted = knownMap.get(activeVid);
          const localFile = videoLocalFiles.get(activeVid);
          if (hosted && localFile && line.trim() === `![recording](./${localFile})`) return hosted;
          return line;
        }
        let out = line;
        for (const [slotKey, url] of knownMap.entries()) {
          if (slotKey.startsWith("evc:media:")) continue;
          for (const ext of ["png", "jpg", "webp"]) {
            out = out.replaceAll(`![${slotKey}](./${slotKey}.${ext})`, `![${slotKey}](${url})`);
          }
        }
        return out;
      });
    };

    const batches = [];
    if (pendingAttachments.length === 0) batches.push([]);
    else {
      for (let i = 0; i < pendingAttachments.length; i += MAX_ATTACH_PER_CALL) {
        batches.push(pendingAttachments.slice(i, i + MAX_ATTACH_PER_CALL));
      }
    }

    let prNumber = existingPr?.number || null;
    let latestBody = existingPr?.body || null;
    let lastRes = null;

    for (const batch of batches) {
      const bodyFile = path.join(stageDir, "pr_body.md");
      const attachArgs = batch.flatMap((x) => ["--attach", `./${x.fileName}`]);

      if (!prNumber) {
        const merged = mergeReportBlock(latestBody, flags.closes, applyKnownHosted(verifiedExistingHosted));
        scanPublicTextPrivacy(merged, "rendered_pr_body");
        fs.writeFileSync(bodyFile, merged, "utf8");
        lastRes = invokeGh(
          stageDir,
          [
            "pr",
            "create",
            ...repoArgs,
            "--base",
            baseBranch,
            "--head",
            headBranch,
            "--title",
            prTitle,
            "--body-file",
            "pr_body.md",
            ...(flags.draft ? ["--draft"] : []),
            ...attachArgs,
          ],
          ghOverride,
          effectiveHost,
        );
        const disc = listOpenPr();
        if (disc) {
          assertPrTarget(disc, "Created");
          prNumber = disc.number;
          latestBody = disc.body;
        }
      } else {
        const fresh = viewPr(prNumber);
        assertPrTarget(fresh, "Pre-edit");
        latestBody = fresh.body;
        const freshUrls = parseHostedSlots(latestBody, effectiveHost);
        for (const [k, u] of freshUrls.entries()) {
          if (expectedDigests.has(k)) {
            try {
              await verifyHostedAssetBytes(u, expectedDigests.get(k), {
                allowPrivateUnverifiedAssets: Boolean(flags["allow-private-unverified-assets"]),
                effectiveHost,
                mediaKind: expectedKinds.get(k),
              });
              verifiedExistingHosted.set(k, u);
            } catch {
              // ignore unverified URL
            }
          }
        }
        const merged = mergeReportBlock(latestBody, flags.closes, applyKnownHosted(verifiedExistingHosted));
        scanPublicTextPrivacy(merged, "rendered_pr_body");
        fs.writeFileSync(bodyFile, merged, "utf8");
        lastRes = invokeGh(
          stageDir,
          ["pr", "edit", String(prNumber), ...repoArgs, "--body-file", "pr_body.md", ...attachArgs],
          ghOverride,
          effectiveHost,
        );
        if (lastRes.status !== 0) {
          throw new Error(`gh pr edit #${prNumber} failed: ${(lastRes.stderr || lastRes.stdout || "").trim()}`);
        }
        latestBody = viewPr(prNumber).body;
      }
    }

    if (!prNumber) {
      throw new Error(`gh PR creation failed: ${(lastRes?.stderr || lastRes?.stdout || "").trim()}`);
    }

    const remotePr = viewPr(prNumber);
    assertPrTarget(remotePr, "Remote");
    const remoteBlock = extractReportBlock(remotePr.body || "");
    if (!remoteBlock) throw new Error(`Remote PR #${prNumber} missing verification block.`);

    const residual = [
      ...stripFencesAndInlineCode(remoteBlock.inner).matchAll(
        /!\[(?:evc-[^\]]+|recording)\]\(\.\/evc-[^)]+\)/g,
      ),
    ].map((m) => m[0]);
    if (residual.length > 0) {
      throw new Error(
        `PARTIAL_PUBLISH_INCOMPLETE: PR ${remotePr.url} has un-hosted attachment(s) (${residual.join(", ")}). Re-run publish-pr to recover.`,
      );
    }

    const remoteHosted = parseHostedSlots(remotePr.body || "", effectiveHost);
    for (const slotKey of expectedSlots) {
      const url = remoteHosted.get(slotKey);
      if (!url) throw new Error(`PARTIAL_PUBLISH_INCOMPLETE: missing hosted URL for ${slotKey}.`);
      await verifyHostedAssetBytes(url, expectedDigests.get(slotKey), {
        allowPrivateUnverifiedAssets: Boolean(flags["allow-private-unverified-assets"]),
        effectiveHost,
        mediaKind: expectedKinds.get(slotKey),
      });
    }

    if (
      normalizeReportForCompare(remoteBlock.inner, expectedSlots) !==
      normalizeReportForCompare(expectedReportInner, expectedSlots)
    ) {
      throw new Error(`Remote PR #${prNumber} verification block drifted from expected content.`);
    }
    if (lastRes && lastRes.status !== 0) {
      throw new Error(`gh exited with code ${lastRes.status}: ${(lastRes.stderr || "").trim()}`);
    }

    return {
      headOid: remotePr.headRefOid,
      missingCount: missingCommits.length,
      number: remotePr.number,
      uiCount: expectedSlots.length,
      url: remotePr.url,
      verifiedCount: verifiedCommits.length,
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}
